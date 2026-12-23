// 会话归属确认后，辅助知识准备共享有限等待。忙碌时整轮关闭知识能力，下一轮再试。
import { traceCall } from '../store/diagnostics.js';
import { abortable } from '../llm/structured.js';
import type { StoreLogger } from '../store/context.js';
import { JobError } from '../worker/types.js';
import { StoreError } from '../store/errors.js';

export class Foreground {
  private readonly lifetime = new AbortController();
  private readonly active = new Map<string, { controller: AbortController; task: Promise<boolean>; required: boolean }>();
  private readonly deferred = new Set<string>();
  get signal(): AbortSignal { return this.lifetime.signal; }
  available(id: string): boolean { return !this.signal.aborted && !this.deferred.has(id); }
  reset(id: string): void {
    this.active.get(id)?.controller.abort();
    this.active.delete(id);
    this.deferred.delete(id);
  }
  close(): void { this.lifetime.abort(); this.active.clear(); this.deferred.clear(); }
  constructor(private readonly logger: StoreLogger) {}
  async run(id: string, phase: string, parent: AbortSignal | undefined, prepare: (signal: AbortSignal) => Promise<void>, mode: 'turn' | 'warmup' = 'turn'): Promise<boolean> {
    parent?.throwIfAborted();
    if (!this.available(id)) return false;
    const pending = this.active.get(id);
    if (pending) {
      if (mode === 'turn') pending.required = true;
      return parent ? abortable(pending.task, parent) : pending.task;
    }
    const start = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    const signal = AbortSignal.any([this.signal, controller.signal, ...parent ? [parent] : []]);
    const task = abortable(Promise.resolve().then(() => { signal.throwIfAborted(); return traceCall(this.logger, phase, () => prepare(signal), signal); }), signal)
      .then(() => { signal.throwIfAborted(); return true; })
      .catch((error: unknown) => {
        parent?.throwIfAborted();
        if (error instanceof JobError && error.kind === 'identity') throw error;
        const current = this.active.get(id);
        if (current?.controller === controller && !this.signal.aborted) {
          // 空闲重载不消耗下一轮的准入机会。已有前台请求等待同一任务时仍整轮一致地降级。
          if (current.required) this.deferred.add(id);
          const kind = signal.aborted ? 'deadline' : error instanceof JobError || error instanceof StoreError ? error.kind : 'unavailable';
          this.logger.warn(`ACN foreground deferred phase=${phase} code=${kind} elapsed_ms=${Math.round(performance.now() - start)}`);
        }
        return false;
      }).finally(() => {
        clearTimeout(timer);
        if (this.active.get(id)?.controller === controller) this.active.delete(id);
      });
    this.active.set(id, { controller, task, required: mode === 'turn' });
    return task;
  }
}
