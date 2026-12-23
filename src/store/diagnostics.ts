// 在异步调用链中传递随机追踪号。只输出固定阶段、分类和耗时，不记录业务标识和错误原文。
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { StoreLogger } from './context.js';
import { storageFailure } from './errors.js';

const calls = new AsyncLocalStorage<{ logger: StoreLogger; trace: string }>();
export function reportPhase(phase: string, start: number, code = 'ok'): void {
  const call = calls.getStore();
  if (!call) return;
  const elapsed = Math.round(performance.now() - start);
  const label = /^[a-z_]{1,48}$/.test(code) ? code : 'error';
  const message = 'ACN trace=' + call.trace + ' phase=' + phase + ' code=' + label + ' elapsed_ms=' + elapsed;
  if (label !== 'ok' || elapsed >= 800 && phase.startsWith('lock_')) call.logger.warn(message);
  else if (elapsed >= 50 || !phase.startsWith('lock_')) call.logger.debug(message);
}
export function traceCall<T>(logger: StoreLogger, phase: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return calls.run(calls.getStore() ?? { logger, trace: randomUUID().slice(0, 8) }, async () => {
    const start = performance.now();
    try { const value = await action(); reportPhase(phase, start); return value; }
    catch (error) {
      const code = signal?.aborted ? 'cancelled' : error instanceof Error && 'kind' in error && typeof error.kind === 'string' ? error.kind : storageFailure(error).kind;
      reportPhase(phase, start, code);
      throw error;
    }
  });
}
