// 根据所选路由的能力分配后台输出预算，并给完整的结构化回答留出空间。
import { JobError } from '../worker/types.js';

type ModelBudget = { context?: { contextWindow: number; maxOutputTokens?: number }; defaultMaxTokens?: number };
export function outputControls(configured: number, model: ModelBudget, input: string, system: string): { maxTokens?: number } {
  const context = model.context;
  const knownOutput = context?.maxOutputTokens ?? model.defaultMaxTokens;
  const cap = Math.min(configured, context?.maxOutputTokens ?? configured, model.defaultMaxTokens ?? configured);
  if (context) {
    const remaining = context.contextWindow - Math.ceil((Buffer.byteLength(input) + Buffer.byteLength(system)) / 3) - 128;
    if (remaining < Math.min(cap, 4096, Math.ceil(context.contextWindow / 8))) {
      throw new JobError('context_limit', '本段输入未给模型回答留出足够空间。');
    }
    if (knownOutput !== undefined || configured !== 131072) return { maxTokens: Math.min(cap, remaining) };
  }
  // 路由未声明输出限制时，默认请求使用提供商自己的额度；显式调整的预算仍然生效。
  return knownOutput === undefined && configured === 131072 ? {} : { maxTokens: cap };
}
