import { Injectable } from '@nestjs/common';
import { INodeExecutor } from '../../types';
import { RAGService } from '../../../rag/services/rag.service';
import { ResilienceService } from '../../../../common/services/resilience.service';
import { createHash } from 'node:crypto';

@Injectable()
export class RAGNodeExecutor implements INodeExecutor {
  constructor(private readonly ragService: RAGService, private readonly resilience: ResilienceService) {}

  async execute(node: any, context: Record<string, any>): Promise<Record<string, any>> {
    const nodeData = node.data as any;
    const { knowledgeBaseId, query, topK, similarityThreshold, strategy = 'hybrid', cacheTtl = 60 } = nodeData;

    const resolvedQuery = this.resolveVariables(query, context);

    const cacheKey = `rag:${createHash('sha1').update(`${knowledgeBaseId}:${strategy}:${resolvedQuery}:${topK}`).digest('hex')}`;
    let documents = await this.resilience.getJson<any[]>(cacheKey);
    const cacheHit = Boolean(documents);
    if (!documents) {
      documents = await this.ragService.retrieve(resolvedQuery, knowledgeBaseId, topK, strategy);
      await this.resilience.setJson(cacheKey, documents, Number(cacheTtl));
    }
    if (similarityThreshold != null) {
      documents = documents.filter((document: any) => document.similarity == null || document.similarity >= Number(similarityThreshold));
    }

    return { documents, strategy, cacheHit };
  }

  private resolveVariables(template: string, context: Record<string, any>): string {
    return template.replace(/\{\{(.+?)\}\}/g, (match, p1) => {
      const keys = p1.trim().split('.');
      let value = context;
      for (const key of keys) {
        if (value && typeof value === 'object' && key in value) {
          value = value[key];
        } else {
          return match;
        }
      }
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
    });
  }
}
