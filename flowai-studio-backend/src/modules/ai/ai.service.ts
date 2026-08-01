import { Injectable, Inject, forwardRef, Logger } from '@nestjs/common';
import { Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../common/services/prisma.service';
import { StreamRunDto, RunDto, ChatDto } from './dto/ai.dto';
import { RAGService } from '../rag/services/rag.service';
import { WorkflowExecutorService } from '../workflow/services/workflow-executor.service';
import { Subject } from 'rxjs';
import axios from 'axios';

type LlmProvider = 'ark' | 'qwen';

interface LlmConfig {
  provider: LlmProvider;
  apiKey?: string;
  baseUrl: string;
  model: string;
}

export interface LlmCallResult {
  content: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; estimatedCost: number };
}

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private ragService: RAGService,
    @Inject(forwardRef(() => WorkflowExecutorService))
    private workflowExecutor: WorkflowExecutorService,
  ) {}

  /**
   * Non-streaming workflow run:
   * 1. Find the workflow by appId (or use explicit workflowId)
   * 2. Execute the workflow
   * 3. Return the final context
   */
  async run(userId: string, runDto: RunDto) {
    const workflowId = await this.resolveWorkflowId(userId, runDto.appId, runDto.workflowId);

    const result = await this.workflowExecutor.executeWorkflow(workflowId, {
      inputs: runDto.inputs as Record<string, any>,
      sessionId: runDto.sessionId,
    }, undefined, userId);

    // Extract output node result if present
    const outputResult = this.extractOutputFromContext(result);

    return {
      success: true,
      message: 'Workflow execution completed',
      data: {
        output: outputResult,
        context: result,
      },
    };
  }

  /**
   * Streaming workflow run via SSE:
   * Pushes real-time node execution status events to the client.
   */
  async streamRun(userId: string, streamRunDto: StreamRunDto, res: Response) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    try {
      const workflowId = await this.resolveWorkflowId(userId, streamRunDto.appId, streamRunDto.workflowId);

      const sseSubject = new Subject<any>();

      sseSubject.subscribe({
        next: (event) => {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        },
        complete: () => {
          res.end();
        },
        error: (err) => {
          res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`);
          res.end();
        },
      });

      await this.workflowExecutor.executeWorkflow(workflowId, {
        inputs: streamRunDto.inputs as Record<string, any>,
        sessionId: streamRunDto.sessionId,
      }, sseSubject, userId);

      sseSubject.complete();
    } catch (error) {
      res.write(`data: ${JSON.stringify({ type: 'error', message: error instanceof Error ? error.message : 'Unknown error' })}\n\n`);
      res.end();
    }
  }

  /**
   * Resolve workflowId: use explicit workflowId if provided,
   * otherwise find the latest workflow for the given appId.
   */
  private async resolveWorkflowId(userId: string, appId: string, workflowId?: string): Promise<string> {
    if (workflowId) {
      return workflowId;
    }

    // Validate app ownership
    const app = await this.prisma.application.findUnique({
      where: { id: appId },
    });

    if (!app) {
      throw new Error('Application not found');
    }

    if (app.userId !== userId) {
      throw new Error('You do not have permission to run this application');
    }

    // Find the latest workflow for this app
    const workflow = await this.prisma.workflow.findFirst({
      where: { applicationId: appId },
      orderBy: { updatedAt: 'desc' },
      select: { id: true },
    });

    if (!workflow) {
      throw new Error('No workflow found for this application. Please create a workflow first.');
    }

    return workflow.id;
  }

  /**
   * Extract the output from the execution context.
   * Looks for output node results, or returns the last node's result.
   */
  private extractOutputFromContext(context: Record<string, any>): any {
    // Try to find an output node result (key pattern: node with result property)
    for (const [, value] of Object.entries(context)) {
      if (value && typeof value === 'object' && 'result' in value) {
        // Return the last result found
        continue;
      }
    }

    // Return the whole context if no specific output found
    return context;
  }

  private getLlmConfig(model?: string, providerOverride?: LlmProvider): LlmConfig {
    const provider = providerOverride || this.configService.get<LlmProvider>('LLM_PROVIDER') || 'ark';
    const genericApiKey = this.getTrimmedConfig('LLM_API_KEY');
    const genericBaseUrl = this.getTrimmedConfig('LLM_BASE_URL');
    const genericModel = this.getTrimmedConfig('LLM_MODEL');
    const requestedModel = model?.trim();
    const compatibleModel =
      provider === 'qwen' && requestedModel?.startsWith('doubao-')
        ? undefined
        : provider === 'ark' && requestedModel?.startsWith('qwen-')
          ? undefined
          : requestedModel;

    if (provider === 'qwen') {
      return {
        provider,
        apiKey: genericApiKey || this.getTrimmedConfig('QWEN_API_KEY'),
        baseUrl: genericBaseUrl || this.getTrimmedConfig('QWEN_BASE_URL') || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        model: compatibleModel || genericModel || this.getTrimmedConfig('QWEN_MODEL') || 'qwen-turbo',
      };
    }

    return {
      provider: 'ark',
      apiKey: genericApiKey || this.getTrimmedConfig('ARK_API_KEY'),
      baseUrl: genericBaseUrl || this.getTrimmedConfig('ARK_BASE_URL') || 'https://ark.cn-beijing.volces.com/api/v3',
      model: compatibleModel || genericModel || this.getTrimmedConfig('ARK_MODEL') || 'doubao-seed-1-6-250615',
    };
  }

  private getTrimmedConfig(key: string): string | undefined {
    return this.configService.get<string>(key)?.trim();
  }

  private maskSecret(value?: string): string {
    if (!value) {
      return '<empty>';
    }

    return `${value.slice(0, 4)}... len=${value.length}`;
  }

  private logLlmConfig(config: LlmConfig) {
    this.logger.warn(
      `LLM config: provider=${config.provider}, baseUrl=${config.baseUrl}, model=${config.model}, apiKey=${this.maskSecret(config.apiKey)}`,
    );
  }

  private assertLlmConfigured(config: LlmConfig) {
    if (!config.apiKey) {
      throw new Error(`${config.provider.toUpperCase()} API key is not configured`);
    }
  }

  private async readErrorStream(data: unknown): Promise<string | undefined> {
    if (!data || typeof data !== 'object' || !('on' in data)) {
      return undefined;
    }

    const stream = data as NodeJS.ReadableStream;
    const chunks: Buffer[] = [];

    return new Promise((resolve) => {
      stream.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      stream.on('error', () => resolve(undefined));
    });
  }

  private formatLlmError(code?: string, message?: string, status?: number): string {
    if (code === 'AuthenticationError' && message?.includes('API key format is incorrect')) {
      return '火山方舟 API Key 格式不正确。请使用方舟控制台「API Key 管理」里生成的调用密钥，并更新 .env 中的 LLM_API_KEY/ARK_API_KEY/EMBEDDING_API_KEY。';
    }

    if (code === 'ModelNotOpen') {
      return '火山方舟模型未开通或模型名/推理接入点 ID 不正确。请在 .env 中把 LLM_MODEL/ARK_MODEL 改成方舟控制台里已开通的模型或 ep- 开头的推理接入点 ID。';
    }

    const details = [code, message].filter(Boolean).join(': ');
    if (details) {
      return details;
    }

    return status ? `LLM API 请求失败，HTTP ${status}` : 'LLM API 请求失败';
  }

  private async getLlmErrorMessage(error: unknown): Promise<string> {
    if (!axios.isAxiosError(error)) {
      return error instanceof Error ? error.message : 'Unknown error';
    }

    const status = error.response?.status;
    const responseData = error.response?.data;
    const rawBody =
      typeof responseData === 'string'
        ? responseData
        : await this.readErrorStream(responseData);

    if (rawBody) {
      try {
        const parsed = JSON.parse(rawBody);
        return this.formatLlmError(parsed?.error?.code, parsed?.error?.message, status);
      } catch {
        return rawBody;
      }
    }

    if (responseData && typeof responseData === 'object' && 'error' in responseData) {
      const errorData = responseData as { error?: { code?: string; message?: string } };
      return this.formatLlmError(errorData.error?.code, errorData.error?.message, status);
    }

    return this.formatLlmError(undefined, error.message, status);
  }

  private hasCodeReference(references: any[]): boolean {
    return references.some((ref: any) => ref.metadata?.type === 'code' || ref.metadata?.path);
  }

  async chat(
    userId: string,
    chatDto: ChatDto,
    res: Response,
    signal?: AbortSignal,
  ) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    let activeLlmConfig: LlmConfig | undefined;

    try {
      const startedAt = Date.now();
      const {
        message,
        history = [],
        sessionId = Date.now().toString(),
        knowledgeBaseId,
        continuationContent,
      } = chatDto;
      const llmConfig = this.getLlmConfig();
      activeLlmConfig = llmConfig;
      this.assertLlmConfigured(llmConfig);

      const historyLimit = Number(
        this.configService.get<string>('CHAT_HISTORY_LIMIT') || 6,
      );

      // sessionId 存在时，以服务端持久化记录作为上下文的唯一可信来源。
      // 未传 sessionId 时保留前端 history 兼容旧调用方。
      const persistedHistory = chatDto.sessionId
        ? await this.prisma.chatHistory.findMany({
            where: {
              sessionId,
              userId,
              role: { in: ['user', 'assistant', 'system'] },
            },
            orderBy: { createdAt: 'desc' },
            take: historyLimit,
            select: { role: true, content: true },
          })
        : [];
      const conversationHistory = chatDto.sessionId
        ? persistedHistory.reverse()
        : history.slice(-historyLimit);

      // 1. 保存用户消息。等待落库，确保流结束后立即回溯时记录完整。
      await this.prisma.chatHistory.create({
        data: {
          sessionId,
          role: 'user',
          content: message,
          userId,
          metadata: JSON.stringify({ knowledgeBaseId: knowledgeBaseId || null }),
        },
      });

      let context = '';
      let references: any[] = [];
      let hasCodeReferences = false;
      const ragTopK = Number(this.configService.get<string>('RAG_TOP_K') || 3);
      const maxContextChars = Number(this.configService.get<string>('RAG_MAX_CONTEXT_CHARS') || 5000);
      const codeMaxContextChars = Number(this.configService.get<string>('CODE_RAG_MAX_CONTEXT_CHARS') || 9000);

      // 2. RAG 检索（失败时降级为无知识库模式）
      if (knowledgeBaseId) {
        try {
          const ragStartedAt = Date.now();
          references = await this.ragService.retrieve(message, knowledgeBaseId, ragTopK);
          hasCodeReferences = this.hasCodeReference(references);
          context = references
            .map((ref: any) => ref.content)
            .join('\n\n')
            .slice(0, hasCodeReferences ? codeMaxContextChars : maxContextChars);
          this.logger.log(
            `RAG context ready in ${Date.now() - ragStartedAt}ms: references=${references.length}, chars=${context.length}`,
          );
        } catch (ragError) {
          console.error('RAG 检索失败，降级为普通对话:', ragError.message);
        }
      }

      // 3. 构建消息
      const messages = [];
      if (context) {
        messages.push({
          role: 'system',
          content: `你是一个基于知识库回答问题的助手。请参考以下内容回答：\n\n${context}`,
        });
      }
      messages.push(...conversationHistory);
      if (
        continuationContent &&
        !(
          conversationHistory[conversationHistory.length - 1]?.role === 'assistant' &&
          conversationHistory[conversationHistory.length - 1]?.content === continuationContent
        )
      ) {
        messages.push({ role: 'assistant', content: continuationContent });
      }
      messages.push({ role: 'user', content: message });

      // 4. 调用 OpenAI-compatible 流式 API
      const llmStartedAt = Date.now();
      const response = await axios.post(
        `${llmConfig.baseUrl}/chat/completions`,
        { model: llmConfig.model, messages, stream: true },
        {
          headers: {
            Authorization: `Bearer ${llmConfig.apiKey}`,
            'Content-Type': 'application/json',
          },
          responseType: 'stream',
          timeout: 30000,
          signal,
        },
      );
      this.logger.log(
        `LLM stream connected in ${Date.now() - llmStartedAt}ms, totalBeforeStream=${Date.now() - startedAt}ms, messages=${messages.length}`,
      );

      let fullAssistantContent = '';
      let firstTokenLogged = false;

      await new Promise<void>((resolve) => {
        let settled = false;

        const cleanup = () => {
          signal?.removeEventListener('abort', handleAbort);
        };

        const saveAssistantMessage = async (interrupted: boolean) => {
          if (!fullAssistantContent) return;
          await this.prisma.chatHistory.create({
            data: {
              sessionId,
              role: 'assistant',
              content: fullAssistantContent,
              userId,
              metadata: JSON.stringify({
                knowledgeBaseId: knowledgeBaseId || null,
                interrupted,
              }),
            },
          });
        };

        const finish = async (interrupted: boolean) => {
          if (settled) return;
          settled = true;
          cleanup();

          try {
            await saveAssistantMessage(interrupted);
            if (!interrupted && !res.destroyed && !res.writableEnded) {
              res.write(
                `data: ${JSON.stringify({
                  type: 'done',
                  sessionId,
                })}\n\n`,
              );
              res.end();
            }
          } catch (error) {
            const safeMsg = (
              error instanceof Error ? error.message : '保存助手消息失败'
            ).replace(/[\n\r]/g, ' ');
            this.logger.error(`保存助手消息失败: ${safeMsg}`);
            if (!res.destroyed && !res.writableEnded) {
              res.write(
                `data: ${JSON.stringify({ type: 'error', message: safeMsg })}\n\n`,
              );
              res.end();
            }
          } finally {
            resolve();
          }
        };

        function handleAbort() {
          response.data.destroy();
          void finish(true);
        }

        signal?.addEventListener('abort', handleAbort, { once: true });

        response.data.on('data', (chunk: Buffer) => {
          if (settled || signal?.aborted) return;
          const lines = chunk.toString().split('\n').filter((line) => line.trim() !== '');
          for (const line of lines) {
            if (line.includes('[DONE]')) continue;
            if (line.startsWith('data: ')) {
              try {
                const data = JSON.parse(line.slice(6));
                const content = data.choices[0]?.delta?.content || '';
                if (content) {
                  if (!firstTokenLogged) {
                    firstTokenLogged = true;
                    this.logger.log(`LLM first token in ${Date.now() - llmStartedAt}ms, total=${Date.now() - startedAt}ms`);
                  }
                  fullAssistantContent += content;
                  if (!res.destroyed && !res.writableEnded) {
                    res.write(`data: ${JSON.stringify({ type: 'text', content })}\n\n`);
                  }
                }
              } catch {
                // 忽略解析错误
              }
            }
          }
        });

        response.data.on('end', () => {
          void finish(false);
        });

        response.data.on('error', (err: Error) => {
          if (signal?.aborted) {
            void finish(true);
            return;
          }
          if (settled) return;
          settled = true;
          cleanup();
          console.error('LLM 流式响应错误:', err.message);
          const safeMsg = (err.message || '流式响应异常').replace(/[\n\r]/g, ' ');
          if (!res.destroyed && !res.writableEnded) {
            res.write(`data: ${JSON.stringify({ type: 'error', message: safeMsg })}\n\n`);
            res.end();
          }
          resolve();
        });
      });

    } catch (error) {
      if (signal?.aborted) return;
      if (activeLlmConfig) {
        this.logLlmConfig(activeLlmConfig);
      }
      const errorMessage = await this.getLlmErrorMessage(error);
      console.error('Chat error:', errorMessage);
      const safeMsg = errorMessage.replace(/[\n\r]/g, ' ');
      res.write(`data: ${JSON.stringify({ type: 'error', message: safeMsg })}\n\n`);
      res.end();
    }
  }

  async chatWithLLM(
    userPrompt: string,
    systemPrompt?: string,
    history: any[] = [],
    model?: string,
    temperature = 0.7,
    maxTokens = 2048,
    signal?: AbortSignal,
    provider?: LlmProvider,
  ): Promise<LlmCallResult> {
    const llmConfig = this.getLlmConfig(model, provider);
    this.assertLlmConfigured(llmConfig);

    const messages = [];
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    messages.push(...history);
    messages.push({ role: 'user', content: userPrompt });

    try {
      const response = await axios.post(
        `${llmConfig.baseUrl}/chat/completions`,
        {
          model: llmConfig.model,
          messages,
          temperature,
          max_tokens: maxTokens,
        },
        {
          headers: {
            Authorization: `Bearer ${llmConfig.apiKey}`,
            'Content-Type': 'application/json',
          },
          signal,
        },
      );
      const rawUsage = response.data.usage || {};
      const inputTokens = Number(rawUsage.prompt_tokens || 0);
      const outputTokens = Number(rawUsage.completion_tokens || 0);
      const totalTokens = Number(rawUsage.total_tokens || inputTokens + outputTokens);
      const estimatedCost = Number(((inputTokens * 0.0005 + outputTokens * 0.002) / 1000).toFixed(8));
      return {
        content: response.data.choices[0].message.content,
        model: llmConfig.model,
        usage: { inputTokens, outputTokens, totalTokens, estimatedCost },
      };
    } catch (error) {
      this.logLlmConfig(llmConfig);
      const errorMessage = await this.getLlmErrorMessage(error);
      console.error('Error calling LLM API:', errorMessage);
      throw new Error(errorMessage);
    }
  }

  async getChatHistory(userId: string, sessionId: string) {
    const messages = await this.prisma.chatHistory.findMany({
      where: {
        sessionId,
        userId,
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        role: true,
        content: true,
        toolCalls: true,
        metadata: true,
        createdAt: true,
      },
    });

    return messages.map((item) => ({
      ...item,
      toolCalls: this.parseStoredJson(item.toolCalls, []),
      metadata: this.parseStoredJson(item.metadata, {}),
    }));
  }

  async getAllChatHistories(userId: string, appId?: string) {
    const messages = await this.prisma.chatHistory.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: {
        sessionId: true,
        role: true,
        content: true,
        metadata: true,
        createdAt: true,
      },
    });

    const sessions = new Map<
      string,
      {
        sessionId: string;
        title: string;
        preview: string;
        messageCount: number;
        lastMessageAt: Date;
        knowledgeBaseId?: string;
      }
    >();

    for (const item of messages) {
      const metadata = this.parseStoredJson<Record<string, unknown>>(
        item.metadata,
        {},
      );
      if (appId && metadata.appId !== appId) continue;

      const existing = sessions.get(item.sessionId);
      if (!existing) {
        sessions.set(item.sessionId, {
          sessionId: item.sessionId,
          title: '',
          preview: item.content.slice(0, 80),
          messageCount: 1,
          lastMessageAt: item.createdAt,
          knowledgeBaseId:
            typeof metadata.knowledgeBaseId === 'string'
              ? metadata.knowledgeBaseId
              : undefined,
        });
      } else {
        existing.messageCount += 1;
      }

      const session = sessions.get(item.sessionId)!;
      if (item.role === 'user') {
        // 当前遍历顺序为倒序，持续覆盖后最终保留首条用户消息作为标题。
        session.title = item.content.slice(0, 40);
      }
    }

    return Array.from(sessions.values()).map((session) => ({
      ...session,
      title: session.title || '新对话',
    }));
  }

  private parseStoredJson<T>(value: string | null, fallback: T): T {
    if (!value) return fallback;
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
}
