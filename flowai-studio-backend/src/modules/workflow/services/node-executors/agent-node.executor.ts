import { Injectable } from '@nestjs/common';
import { INodeExecutor } from '../../types';
import { AiService } from '../../../ai/ai.service';

@Injectable()
export class AgentNodeExecutor implements INodeExecutor {
  constructor(private readonly aiService: AiService) {}

  async execute(node: any, context: Record<string, any>, runtime?: { signal?: AbortSignal }) {
    const data = node.data || {};
    const systemPrompt = [
      `你是智能体「${data.role || data.label || 'Agent'}」。`,
      data.goal ? `目标：${data.goal}` : '',
      data.instructions || '',
      Array.isArray(data.toolIds) && data.toolIds.length ? `可用工具 ID：${data.toolIds.join(', ')}` : '',
      '根据上下文给出下一步最可靠的执行结果。',
    ].filter(Boolean).join('\n');
    const response = await this.aiService.chatWithLLM(
      `当前工作流上下文：\n${JSON.stringify(context)}`,
      systemPrompt,
      [],
      data.model,
      Number(data.temperature ?? 0.3),
      Number(data.maxTokens ?? 2048),
      runtime?.signal,
      data.provider,
    );
    return { result: response.content, model: response.model, agentRole: data.role, __usage: response.usage };
  }
}
