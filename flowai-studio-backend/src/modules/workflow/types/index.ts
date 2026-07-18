export interface INodeExecutor {
  execute(
    node: any,
    context: Record<string, any>,
    runtime?: { signal?: AbortSignal; traceId?: string; executionId?: string },
  ): Promise<Record<string, any>>;
}
