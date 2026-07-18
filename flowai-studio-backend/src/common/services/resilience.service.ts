import { HttpException, HttpStatus, Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

type CacheEntry = { value: string; expiresAt: number };
type CircuitState = { failures: number; openedAt?: number };

@Injectable()
export class ResilienceService implements OnModuleDestroy {
  private readonly logger = new Logger(ResilienceService.name);
  private readonly memory = new Map<string, CacheEntry>();
  private readonly rateWindows = new Map<string, { count: number; resetAt: number }>();
  private readonly circuits = new Map<string, CircuitState>();
  private readonly maxEntries: number;
  private readonly redis?: Redis;

  constructor(private readonly config: ConfigService) {
    this.maxEntries = Number(config.get<string>('CACHE_MAX_ENTRIES') || 300);
    const redisUrl = config.get<string>('REDIS_URL')?.trim();
    if (redisUrl) {
      this.redis = new Redis(redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
      });
      this.redis.on('error', (error) => this.logger.warn(`Redis unavailable, using memory cache: ${error.message}`));
      this.redis.connect().catch(() => undefined);
    }
  }

  async getJson<T>(key: string): Promise<T | undefined> {
    if (this.redis?.status === 'ready') {
      try {
        const value = await this.redis.get(key);
        if (value) return JSON.parse(value) as T;
      } catch {
        // Fall through to LRU memory cache.
      }
    }
    const entry = this.memory.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.memory.delete(key);
      return undefined;
    }
    this.memory.delete(key);
    this.memory.set(key, entry);
    return JSON.parse(entry.value) as T;
  }

  async setJson(key: string, value: unknown, ttlSeconds = 60): Promise<void> {
    const serialized = JSON.stringify(value);
    if (this.redis?.status === 'ready') {
      await this.redis.set(key, serialized, 'EX', ttlSeconds).catch(() => undefined);
    }
    this.memory.delete(key);
    this.memory.set(key, { value: serialized, expiresAt: Date.now() + ttlSeconds * 1000 });
    while (this.memory.size > this.maxEntries) {
      const oldest = this.memory.keys().next().value as string | undefined;
      if (!oldest) break;
      this.memory.delete(oldest);
    }
  }

  async assertRateLimit(key: string, limit?: number, windowSeconds?: number): Promise<void> {
    const max = limit || Number(this.config.get<string>('RATE_LIMIT_MAX') || 30);
    const window = windowSeconds || Number(this.config.get<string>('RATE_LIMIT_WINDOW_SECONDS') || 60);
    const redisKey = `rate:${key}`;
    if (this.redis?.status === 'ready') {
      const count = await this.redis.incr(redisKey);
      if (count === 1) await this.redis.expire(redisKey, window);
      if (count > max) throw new HttpException('请求过于频繁，请稍后重试', HttpStatus.TOO_MANY_REQUESTS);
      return;
    }
    const now = Date.now();
    const state = this.rateWindows.get(redisKey);
    if (!state || state.resetAt <= now) {
      this.rateWindows.set(redisKey, { count: 1, resetAt: now + window * 1000 });
      return;
    }
    state.count += 1;
    if (state.count > max) throw new HttpException('请求过于频繁，请稍后重试', HttpStatus.TOO_MANY_REQUESTS);
  }

  async withCircuitBreaker<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const threshold = Number(this.config.get<string>('CIRCUIT_BREAKER_THRESHOLD') || 3);
    const cooldown = Number(this.config.get<string>('CIRCUIT_BREAKER_COOLDOWN_MS') || 30000);
    const state = this.circuits.get(key) || { failures: 0 };
    if (state.openedAt && Date.now() - state.openedAt < cooldown) {
      throw new ServiceUnavailableException(`${key} 服务暂时不可用，熔断保护已开启`);
    }
    try {
      const result = await operation();
      this.circuits.delete(key);
      return result;
    } catch (error) {
      state.failures += 1;
      state.openedAt = state.failures >= threshold ? Date.now() : undefined;
      this.circuits.set(key, state);
      throw error;
    }
  }

  async onModuleDestroy() {
    await this.redis?.quit().catch(() => undefined);
  }
}
