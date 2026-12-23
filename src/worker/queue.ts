// 队列的短事务使用独立文件锁；持锁期间不执行任务或调用模型。
import { FormationStore } from '../formation/checkpoint.js';
import { processedThrough, TranscriptStore } from '../formation/transcript.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import type { StoreContext } from '../store/context.js';
import { setTimeout as delay } from 'node:timers/promises';
import { hasCode, StoreError, LockTimeoutError } from '../store/errors.js';
import { readYamlOr, writeYamlAtomic } from '../store/yaml.js';
import { withFileLock } from '../store/lock.js';
import { JobError, JobSchema, jobPriority } from './types.js';
import type { Job, JobKind } from './types.js';

// 领取与抢占共享可执行条件；保留的禁用、暂停或退避任务不能阻塞低优先级工作。
export function runnableJob(job: Job, kinds: Pick<ReadonlySet<JobKind>, 'has'>, now = Date.now()): boolean {
  return job.state === 'queued' && job.payload['paused'] !== true && kinds.has(job.kind) && (job.nextRunAt ?? 0) <= now;
}

export class JobQueue {
  constructor(readonly context: StoreContext) {}
  async list(): Promise<Job[]> {
    let entries;
    try { entries = await fs.readdir(this.context.paths.jobs, { withFileTypes: true }); }
    catch (error) { if (hasCode(error, 'ENOENT')) return []; throw error; }
    const values = await Promise.all(entries.filter((entry) => entry.isFile() && /^[a-zA-Z0-9_-]+\.yaml$/.test(entry.name)).map((entry) => this.read(entry.name.slice(0, -5))));
    return values.filter((value) => value !== null);
  }
  async read(id: string): Promise<Job | null> {
    // 已移除的旧任务保留原文件，不加载、不执行，也不阻塞现有知识任务。
    const value = await readYamlOr(this.context.paths.job(id), z.preprocess((value) => typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'memory_review' ? null : value, JobSchema.nullable()), () => null);
    if (value !== null && value.id !== id) throw new StoreError('decode', 'Job ID differs from its filename.');
    // 旧 retry() 保留 createdAt、刷新 updatedAt，并清零 attempts 和退避。领取时将识别出的意图一并持久化。
    if (value && (value.kind === 'recap' || value.kind === 'finalize') && value.state === 'queued' &&
      value.payload['explicitRetry'] === undefined && value.attempts === 0 && value.updatedAt > value.createdAt && value.nextRunAt === undefined) {
      value.payload['explicitRetry'] = true;
    }
    return value;
  }
  private write(job: Job): Promise<void> { return writeYamlAtomic(this.context.paths.job(job.id), job, JobSchema, this.context.logger); }
  private locked<T>(action: () => Promise<T>): Promise<T> { return withFileLock(this.context.paths.jobQueueLock, action, { timeoutMs: this.context.lockTimeoutMs }); }
  enqueue(kind: JobKind, payload: Job['payload'], sessionId?: string): Promise<Job> {
    return this.locked(async () => {
      const jobs = await this.list();
      if (kind === 'dream') { const pending = jobs.find((job) => job.kind === kind && (job.state === 'queued' || job.state === 'running')); if (pending !== undefined) return pending; }
      const same = jobs.find((job) => job.kind === kind && job.sessionId === sessionId && job.state === 'queued' && JSON.stringify(job.payload) === JSON.stringify(payload));
      if (same !== undefined) return same;
      const now = Date.now();
      const job = JobSchema.parse({ schemaVersion: 1, id: randomUUID(), kind, ...(sessionId === undefined ? {} : { sessionId }), payload, state: 'queued', attempts: 0, createdAt: now, updatedAt: now, ordinal: Math.max(0, ...jobs.map((job) => job.ordinal ?? 0)) + 1 });
      // 收尾任务持久化后才可替代它实际覆盖、且当前可处理的复盘。
      await this.write(job);
      if (kind === 'finalize' && !await this.formationBlocked(job, jobs)) {
        for (const previous of jobs) {
          if (previous.kind !== 'recap' || previous.sessionId !== sessionId || previous.state !== 'queued') continue;
          if (!this.covers(job, previous)) continue;
          await this.write({ ...previous, state: 'succeeded', updatedAt: now, result: { skipped: 'superseded' } });
        }
      }
      return job;
    });
  }
  recoverRunning(exclude?: ReadonlySet<string>): Promise<void> { return this.locked(async () => {
    for (const job of await this.list()) if (job.state === 'running' && !exclude?.has(job.id)) await this.write({ ...job, state: 'queued', updatedAt: Date.now() });
  }); }
  covers(covering: Job, covered: Job): boolean {
    const end = covering.payload['untilSeq'];
    const previous = covered.payload['untilSeq'];
    return typeof end !== 'number' || typeof previous !== 'number' || end >= previous;
  }
  async formationBlocked(job: Job, all: readonly Job[], cursor?: number): Promise<boolean> {
    if (!job.sessionId || job.kind !== 'recap' && job.kind !== 'finalize') return false;
    const until = job.payload['untilSeq'];
    if (typeof until !== 'number') return false;
    const barriers = all.filter((row) => row.id !== job.id && row.sessionId === job.sessionId &&
      (row.kind === 'recap' || row.kind === 'finalize') && ['cancelled', 'failed', 'skipping'].includes(row.state) &&
      typeof row.payload['untilSeq'] === 'number' && (row.state === 'skipping' || row.payload['untilSeq'] < until || row.payload['untilSeq'] === until && job.payload['explicitRetry'] !== true));
    if (!barriers.length) return false;
    if (barriers.some((row) => row.state === 'skipping')) return true;
    try {
      const through = cursor ?? processedThrough(await new TranscriptStore(this.context).state(job.sessionId));
      return barriers.some((row) => Number(row.payload['untilSeq']) > through);
    } catch (error) {
      if (!(error instanceof StoreError || error instanceof z.ZodError)) throw error;
      return true;
    }
  }
  claim(kinds: ReadonlySet<JobKind>, pending?: ReadonlyMap<string, readonly [Job, ...unknown[]]>): Promise<Job | null> { return this.locked(async () => {
    const now = Date.now();
    const all = await this.list();
    // 写入跳过意图之后才移动游标。按 queue → knowledge → session 的顺序恢复中断的操作。
    for (const job of all) if (job.state === 'skipping') {
      if ((job.nextRunAt ?? 0) > now) continue;
      try {
        await withFileLock(this.context.paths.knowledgeLock, () => this.finishSkip(job), { timeoutMs: 0 });
        job.state = 'skipped';
      } catch {
        // 保留跳过意图；一个会话的存储故障不应占住整个队列。
        await this.write({ ...job, nextRunAt: now + 60_000, lastErrorKind: 'storage', lastError: '跳过操作等待本地存储恢复。' });
      }
    }
    const jobs: Job[] = [];
    const waiting = new Set<string>();
    if (pending) for (const [job] of pending.values()) {
      if (job.sessionId && (job.kind === 'recap' || job.kind === 'finalize')) waiting.add(job.sessionId);
    }
    for (const job of all) {
      // 如果上次写盘已成功但解锁失败，先确认状态再允许同一任务重新领取。
      if (pending?.has(job.id)) continue;
      // 同一会话的上一段尚未写回结果时，保留处理顺序；其他会话照常消费。
      if (job.sessionId && waiting.has(job.sessionId) && (job.kind === 'recap' || job.kind === 'finalize')) continue;
      if (runnableJob(job, kinds, now) && !await this.formationBlocked(job, all)) jobs.push(job);
    }
    jobs.sort((a, b) => jobPriority[a.kind] - jobPriority[b.kind] || (a.ordinal !== undefined && b.ordinal !== undefined ? a.ordinal - b.ordinal : a.createdAt - b.createdAt) || a.id.localeCompare(b.id));
    const first = jobs[0];
    if (first === undefined) return null;
    const job: Job = { ...first, state: 'running', attempts: first.attempts + 1, updatedAt: Date.now() };
    await this.write(job);
    return job;
  }); }
  settle(job: Job, state: Job['state'], details: Partial<Pick<Job, 'lastError' | 'lastErrorKind' | 'nextRunAt' | 'result' | 'attempts'>> = {}): Promise<void> { return this.locked(async () => {
    const current = await this.read(job.id);
    // 写入已经落盘但释放锁失败时，重试不能覆盖终态、手动操作或新一轮领取。
    if (job.state === 'running' && (current?.state !== 'running' || current.attempts !== job.attempts ||
      (job.kind === 'recap' || job.kind === 'finalize') && current.updatedAt !== job.updatedAt)) return;
    if (current?.state === 'cancelled' || current?.state === 'skipping' || current?.state === 'skipped') return;
    const next = { ...job, payload: current?.payload ?? job.payload, state, updatedAt: Date.now() };
    delete next.lastError; delete next.lastErrorKind; delete next.nextRunAt; delete next.result;
    await this.write({ ...next, ...details });
  }); }
  async controlFormation(id: string, action: 'cancel_recap' | 'skip_recap', version: number): Promise<void> {
    const store = new FormationStore(this.context);
    // 队列与知识锁顺序固定。竞争时快速释放队列，在锁外等下一次机会。
    const deadline = Date.now() + Math.min(this.context.lockTimeoutMs ?? 400, 400);
    for (;;) try {
      await withFileLock(this.context.paths.jobQueueLock, () => withFileLock(this.context.paths.knowledgeLock, async () => {
      const job = await this.read(id);
      if (!job?.sessionId || (job.kind !== 'recap' && job.kind !== 'finalize') || job.updatedAt !== version) throw new JobError('validation', '任务已变化，请刷新后重试。');
      const until = job.payload['untilSeq'];
      if (typeof until !== 'number' || !Number.isSafeInteger(until) || until < 0) throw new JobError('validation', '任务区间无效。');
      const checkpoint = await store.read(job.sessionId);
      if (checkpoint?.jobId === id) throw new JobError('validation', '任务已开始提交，请刷新查看结果。');
      if (action === 'cancel_recap') {
        if (!['running', 'queued', 'failed'].includes(job.state)) throw new JobError('validation', '任务已结束。');
        const next: Job = { ...job, state: 'cancelled', updatedAt: Math.max(Date.now(), job.updatedAt + 1) };
        delete next.lastError; delete next.lastErrorKind; delete next.nextRunAt;
        await this.write(next);
      } else {
        if (!['failed', 'cancelled'].includes(job.state)) throw new JobError('validation', '请先取消任务。');
        const cursor = processedThrough(await store.transcript.state(job.sessionId));
        if (checkpoint?.status === 'prepared' && checkpoint.fromSeq < until && checkpoint.untilSeq > cursor) throw new JobError('validation', '此区间的知识正在提交，请稍后刷新。');
        const earlier = (await this.list()).some((row) => row.id !== id && row.sessionId === job.sessionId && (row.kind === 'recap' || row.kind === 'finalize') &&
          ['failed', 'cancelled', 'skipping', 'running', 'queued'].includes(row.state) && typeof row.payload['untilSeq'] === 'number' && row.payload['untilSeq'] > cursor && row.payload['untilSeq'] < until);
        if (earlier) throw new JobError('validation', '请先处理此会话中较早的区间。');
        const intent: Job = { ...job, state: 'skipping', updatedAt: Math.max(Date.now(), job.updatedAt + 1) };
        delete intent.lastError; delete intent.lastErrorKind; delete intent.nextRunAt;
        await this.write(intent);
        await this.finishSkip(intent);
      }
      }, { timeoutMs: 0 }), { timeoutMs: Math.max(0, deadline - Date.now()) });
      return;
    } catch (error) {
      if (!(error instanceof LockTimeoutError)) throw error;
      if (Date.now() >= deadline) throw new JobError('knowledge_busy', '知识库正忙，任务状态可能已变化，请刷新后重试。');
      await delay(25);
    }
  }
  private async finishSkip(job: Job): Promise<void> {
    const until = job.payload['untilSeq'];
    if (!job.sessionId || (job.kind !== 'recap' && job.kind !== 'finalize') || typeof until !== 'number') throw new JobError('validation', '跳过任务缺少区间。');
    const store = new FormationStore(this.context);
    const transcript = store.transcript;
    if ((await store.read(job.sessionId))?.status === 'prepared') await store.recoverLocked();
    if (until > processedThrough(await transcript.state(job.sessionId))) await transcript.advance(job.sessionId, job.kind, until, true);
    await this.write({ ...job, state: 'skipped', updatedAt: Math.max(Date.now(), job.updatedAt + 1) });
  }
  pauseDream(paused: boolean): Promise<Job[]> { return this.locked(async () => {
    const result: Job[] = [];
    for (const job of await this.list()) if (job.kind === 'dream' && (job.state === 'queued' || job.state === 'running')) {
      // 兼容旧额度暂停：恢复后只做有限收尾，不给原任务重新分配探索额度。
      const next: Job = { ...job, payload: { ...job.payload, paused }, updatedAt: Date.now() };
      delete next.payload['budget_exhausted']; delete next.payload['budget_epoch'];
      await this.write(next); result.push(next);
    }
    return result;
  }); }
  retry(id: string): Promise<Job> { return this.locked(async () => {
    const job = await this.read(id);
    if (job === null || job.state !== 'failed' && job.state !== 'cancelled') throw new JobError('validation', '只能重试已失败的任务；请从 /acn-status 复制任务 ID。');
    const next: Job = { ...job, state: 'queued', attempts: 0, updatedAt: Date.now() };
    next.payload = { ...job.payload, previousAttempts: (typeof job.payload['previousAttempts'] === 'number' ? job.payload['previousAttempts'] : 0) + job.attempts };
    delete next.lastError; delete next.lastErrorKind; delete next.nextRunAt;
    if (job.kind === 'recap' || job.kind === 'finalize') next.payload = { ...next.payload, explicitRetry: true };
    await this.write(next); return next;
  }); }
}
