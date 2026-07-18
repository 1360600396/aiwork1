import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../common/services/prisma.service';
import { ResilienceService } from '../../../common/services/resilience.service';
import { NodeExecutorFactory } from './node-executor.factory';
import { RunWorkflowDto } from '../dto/run-workflow.dto';
import { Subject } from 'rxjs';

type StreamEvent = { type: string; data?: Record<string, unknown>; message?: string };

@Injectable()
export class WorkflowExecutorService {
  private readonly activeExecutions = new Map<string, AbortController>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly factory: NodeExecutorFactory,
    private readonly resilience: ResilienceService,
  ) {}

  async executeWorkflow(
    workflowId: string,
    runDto: RunWorkflowDto,
    sseSubject?: Subject<StreamEvent>,
    userId?: string,
  ) {
    const workflow = await this.prisma.workflow.findUnique({
      where: { id: workflowId },
      include: { application: { select: { userId: true } } },
    });
    if (!workflow) throw new NotFoundException('Workflow not found');
    if (userId && workflow.application.userId !== userId) throw new ForbiddenException('No permission to run this workflow');
    if (userId) await this.resilience.assertRateLimit(`workflow:${userId}`);

    const execution = await this.prisma.workflowExecution.create({
      data: {
        workflowId,
        status: 'running',
        inputs: this.toJson(runDto.inputs),
        logs: '[]',
      },
    });
    const controller = new AbortController();
    const { signal } = controller;
    this.activeExecutions.set(execution.id, controller);
    const logs: Array<Record<string, unknown>> = [];
    const startedAt = Date.now();
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let estimatedCost = 0;

    const emit = (event: StreamEvent) => sseSubject?.next(event);
    const log = (level: string, message: string, nodeId?: string) => {
      const entry = { timestamp: new Date().toISOString(), level, message, nodeId };
      logs.push(entry);
      emit({ type: 'log', data: entry });
    };

    emit({ type: 'execution_started', data: { executionId: execution.id, traceId: execution.traceId } });
    log('info', `Workflow ${workflow.name} started`);

    try {
      const nodes = JSON.parse(workflow.nodes) as any[];
      const edges = JSON.parse(workflow.edges) as any[];
      const adjList = new Map<string, { target: string; sourceHandle?: string }[]>();
      const inDegree = new Map<string, number>();
      nodes.forEach((node) => { adjList.set(node.id, []); inDegree.set(node.id, 0); });
      edges.forEach((edge) => {
        adjList.get(edge.source)?.push({ target: edge.target, sourceHandle: edge.sourceHandle });
        inDegree.set(edge.target, (inDegree.get(edge.target) || 0) + 1);
      });

      const context: Record<string, any> = { ...runDto.inputs };
      const executed = new Set<string>();
      const skipped = new Set<string>();
      const runtimeInDegree = new Map(inDegree);
      const queue = nodes.filter((node) => inDegree.get(node.id) === 0).map((node) => node.id);

      while (queue.length) {
        this.throwIfAborted(signal);
        const nodeId = queue.shift()!;
        if (executed.has(nodeId) || skipped.has(nodeId)) continue;
        const node = nodes.find((item) => item.id === nodeId);
        if (!node) continue;
        const nodeStartedAt = Date.now();
        const span = await this.prisma.executionSpan.create({
          data: {
            executionId: execution.id,
            traceId: execution.traceId,
            nodeId,
            nodeType: node.type,
            nodeName: node.data?.label,
            input: this.toJson(context),
            logs: '[]',
          },
        });

        emit({ type: 'node_status', data: { nodeId, spanId: span.spanId, status: 'running', startedAt: new Date().toISOString() } });
        log('info', `Node ${node.data?.label || nodeId} started`, nodeId);
        try {
          const rawOutput = await this.resilience.withCircuitBreaker(
            `node:${node.type}`,
            () => this.factory.getExecutor(node.type).execute(node, context, { signal, traceId: execution.traceId, executionId: execution.id }),
          );
          this.throwIfAborted(signal);
          const usage = rawOutput?.__usage || {};
          const output = { ...rawOutput };
          delete output.__usage;
          inputTokens += Number(usage.inputTokens || 0);
          outputTokens += Number(usage.outputTokens || 0);
          totalTokens += Number(usage.totalTokens || 0);
          estimatedCost += Number(usage.estimatedCost || 0);
          context[nodeId] = output;
          executed.add(nodeId);
          const duration = Date.now() - nodeStartedAt;
          await this.prisma.executionSpan.update({
            where: { id: span.id },
            data: {
              status: 'success', output: this.toJson(output), duration, completedAt: new Date(),
              inputTokens: Number(usage.inputTokens || 0), outputTokens: Number(usage.outputTokens || 0),
              totalTokens: Number(usage.totalTokens || 0), estimatedCost: Number(usage.estimatedCost || 0),
            },
          });
          emit({ type: 'node_status', data: { nodeId, spanId: span.spanId, status: 'success', output, duration, usage } });
          log('info', `Node completed in ${duration}ms`, nodeId);

          const downstream = adjList.get(nodeId) || [];
          if (node.type === 'condition') {
            const matchHandle = output?.result ? 'true' : 'false';
            for (const edge of downstream) {
              if (edge.sourceHandle === matchHandle) this.activate(edge.target, runtimeInDegree, queue);
              else this.skipBranch(edge.target, adjList, skipped, emit);
            }
          } else {
            downstream.forEach((edge) => {
              if (!skipped.has(edge.target)) this.activate(edge.target, runtimeInDegree, queue);
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          const cancelled = signal.aborted;
          await this.prisma.executionSpan.update({
            where: { id: span.id },
            data: { status: cancelled ? 'cancelled' : 'failed', error: message, duration: Date.now() - nodeStartedAt, completedAt: new Date() },
          });
          emit({ type: 'node_status', data: { nodeId, spanId: span.spanId, status: cancelled ? 'cancelled' : 'failed', error: message } });
          throw error;
        }
      }

      const duration = Date.now() - startedAt;
      log('info', `Workflow completed in ${duration}ms`);
      await this.prisma.workflowExecution.update({
        where: { id: execution.id },
        data: {
          status: 'success', context: this.toJson(context), logs: this.toJson(logs), duration,
          inputTokens, outputTokens, totalTokens, estimatedCost, completedAt: new Date(),
        },
      });
      emit({ type: 'done', data: { executionId: execution.id, traceId: execution.traceId, finalContext: context, duration, usage: { inputTokens, outputTokens, totalTokens, estimatedCost } } });
      return context;
    } catch (error) {
      const cancelled = signal.aborted;
      const message = cancelled ? 'Execution cancelled' : error instanceof Error ? error.message : 'Unknown error';
      log(cancelled ? 'warn' : 'error', message);
      await this.prisma.workflowExecution.update({
        where: { id: execution.id },
        data: {
          status: cancelled ? 'cancelled' : 'failed', error: message, logs: this.toJson(logs),
          duration: Date.now() - startedAt, inputTokens, outputTokens, totalTokens, estimatedCost, completedAt: new Date(),
        },
      });
      emit({ type: cancelled ? 'cancelled' : 'error', data: { executionId: execution.id, traceId: execution.traceId, message } });
      if (!cancelled) throw error;
      return {};
    } finally {
      this.activeExecutions.delete(execution.id);
    }
  }

  async cancelExecution(executionId: string, userId: string) {
    const execution = await this.getExecution(executionId, userId);
    const controller = this.activeExecutions.get(executionId);
    if (controller) controller.abort();
    if (!controller && ['pending', 'running'].includes(execution.status)) {
      await this.prisma.workflowExecution.update({ where: { id: executionId }, data: { status: 'cancelled', completedAt: new Date() } });
    }
    return { executionId, status: 'cancelled' };
  }

  async listExecutions(workflowId: string, userId: string) {
    await this.assertWorkflowOwner(workflowId, userId);
    return this.prisma.workflowExecution.findMany({
      where: { workflowId }, orderBy: { createdAt: 'desc' }, take: 50,
      select: { id: true, traceId: true, status: true, duration: true, inputTokens: true, outputTokens: true, totalTokens: true, estimatedCost: true, error: true, startedAt: true, completedAt: true },
    });
  }

  async getExecution(executionId: string, userId: string) {
    const execution = await this.prisma.workflowExecution.findUnique({
      where: { id: executionId }, include: { spans: { orderBy: { startedAt: 'asc' } }, workflow: { include: { application: true } } },
    });
    if (!execution) throw new NotFoundException('Execution not found');
    if (execution.workflow.application.userId !== userId) throw new ForbiddenException('No permission to access this execution');
    return execution;
  }

  private async assertWorkflowOwner(workflowId: string, userId: string) {
    const workflow = await this.prisma.workflow.findUnique({ where: { id: workflowId }, include: { application: true } });
    if (!workflow) throw new NotFoundException('Workflow not found');
    if (workflow.application.userId !== userId) throw new ForbiddenException('No permission to access this workflow');
  }

  private activate(nodeId: string, degrees: Map<string, number>, queue: string[]) {
    const degree = (degrees.get(nodeId) || 1) - 1;
    degrees.set(nodeId, degree);
    if (degree <= 0) queue.push(nodeId);
  }

  private skipBranch(nodeId: string, adj: Map<string, { target: string }[]>, skipped: Set<string>, emit: (event: StreamEvent) => void) {
    if (skipped.has(nodeId)) return;
    skipped.add(nodeId);
    emit({ type: 'node_status', data: { nodeId, status: 'skipped' } });
    (adj.get(nodeId) || []).forEach((edge) => this.skipBranch(edge.target, adj, skipped, emit));
  }

  private throwIfAborted(signal: AbortSignal) {
    if (signal.aborted) throw new Error('Execution cancelled');
  }

  private toJson(value: unknown): string {
    return JSON.stringify(value ?? null);
  }
}
