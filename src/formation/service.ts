// 形成服务统一编排增量、触发、抢占和恢复；模型调用与本地提交分阶段执行。
import type { AcnKnowledge } from '../knowledge/service.js';
import type { StructuredBackend } from '../llm/structured.js';
import { structuredCall } from '../llm/structured.js';
import { DurableWorker } from '../worker/worker.js';
import type { JobControl } from '../worker/worker.js';
import { JobError, Preempted } from '../worker/types.js';
import type { Job } from '../worker/types.js';
import { writeYamlAtomic } from '../store/yaml.js';
import { withFileLock } from '../store/lock.js';
import { FormationStore } from './checkpoint.js';
import { TranscriptStore, RouteSchema, processedThrough } from './transcript.js';
import { rankedClaims, reuseDuplicates } from './relevance.js';
import { bisect, segments } from './segments.js';
import type { Fragment } from './segments.js';
import type { PreparedFormation } from './prepare.js';
import type { Projection, Route } from './transcript.js';
import { RecapOutputSchema } from './schema.js';
import { prepareFormation, recapClaimIds } from './prepare.js';
import { idleTrigger } from './triggers.js';
import { FormationCapture, formationFault, retryFormation } from './capture.js';
import type { FormationStage, ProjectionReplay } from './capture.js';

export class AcnFormation {
  readonly worker: DurableWorker;
  readonly transcript: TranscriptStore;
  private pending = Promise.resolve();
  private readonly captures: FormationCapture;
  private readonly compactions = new Map<string, number>();
  private readonly archiveChecks = new Map<string, boolean>();
  private archiveView: ReadonlySet<string> | undefined;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly attached = new Set<string>();
  private readonly activeSessions = new Set<string>();
  private scanTask: Promise<void> | undefined;
  private readonly unavailable = new Map<string, number>();
  private scanner: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private closing = false;
  private closeTask: Promise<void> | undefined;
  private readonly unregister: (() => void)[];
  private readonly ownsWorker: boolean;
  constructor(readonly knowledge: AcnKnowledge, private readonly backend: StructuredBackend, private readonly render: (name: string, context: object) => string, workerOptions: ConstructorParameters<typeof DurableWorker>[1] = {}, worker?: DurableWorker, private readonly routeReady?: (route: Route) => Promise<boolean>, replay?: ProjectionReplay) {
    this.worker = worker ?? new DurableWorker(knowledge.context(), workerOptions);
    this.ownsWorker = worker === undefined;
    this.transcript = new TranscriptStore(knowledge.context());
    this.captures = new FormationCapture(this.transcript, replay);
    this.unregister = [this.worker.register('recap', (job, control) => this.run(job, control)), this.worker.register('finalize', (job, control) => this.run(job, control))];
  }
  async start(backgroundScan = false): Promise<void> {
    await new FormationStore(this.knowledge.context()).recover(undefined, false);
    await this.worker.start();
    this.started = true;
    const scan = () => {
      if (this.closing || this.scanTask) return;
      this.scanTask = this.scanPending(Date.now()).catch((error: unknown) => this.report('scan', undefined, error)).finally(() => { this.scanTask = undefined; });
    };
    this.scanner = setInterval(scan, this.knowledge.config.formation.recapScanSeconds * 1000);
    this.scanner.unref();
    scan();
    if (!backgroundScan) await this.scanTask;
  }
  attach(id: string): void { this.unavailable.delete(id); this.attached.add(id); this.idle(id); }
  capture(id: string, projection: Projection, compactedUntil?: number): void {
    if (this.closing) return;
    this.schedule('projection', id, async () => {
      this.captures.add(id, projection);
      if (compactedUntil !== undefined && this.knowledge.config.formation.recapOnCompaction) this.compactions.set(id, Math.max(this.compactions.get(id) ?? -1, compactedUntil));
      await this.captures.drain(id);
      // 会话路由已在投影状态中持久化；全局备用路由失败不阻塞本会话复盘。
      if (projection.route !== undefined) {
        const route = projection.route;
        try { await retryFormation(() => this.rememberRoute(route)); }
        catch (error) { this.report('route', id, error); }
      }
      await this.flushCompaction(id);
    });
  }
  private report(stage: FormationStage, id: string | undefined, error: unknown): void {
    this.knowledge.logger.warn(`Knowledge formation failed: stage=${stage} session=${id ?? '-'} code=${formationFault(error)}.`);
  }
  private schedule(stage: FormationStage, id: string | undefined, action: () => Promise<unknown>): void {
    this.pending = this.pending.then(action).then(() => undefined).catch((error: unknown) => { this.report(stage, id, error); });
  }
  private async flushCompaction(id: string): Promise<void> {
    const until = this.compactions.get(id);
    if (until === undefined) return;
    try { await retryFormation(() => this.enqueueNew(id, 'recap', 'compaction', until)); this.compactions.delete(id); }
    catch (error) { this.report('enqueue', id, error); throw new JobError('formation_enqueue', '复盘任务入队失败，投影已保留；请检查本地存储后再次复盘。'); }
  }
  async flush(id?: string): Promise<void> {
    const task = this.pending.then(async () => {
      const ids = id === undefined ? new Set([...await this.transcript.sessions(true), ...this.captures.ids(), ...this.compactions.keys()]) : new Set([id]);
      let failure: Error | undefined;
      for (const current of ids) {
        try { await this.captures.prepare(current); await this.flushCompaction(current); }
        catch (error) { failure ??= error instanceof Error ? error : new JobError('storage', '本地复盘准备失败，请检查存储后重试。'); }
      }
      if (failure !== undefined) throw failure;
    });
    this.pending = task.catch(() => {});
    await task;
  }
  private async rememberRoute(route: Route): Promise<void> {
    const context = this.knowledge.context();
    await withFileLock(`${context.paths.lastRoute}.lock`, () => writeYamlAtomic(context.paths.lastRoute, route, RouteSchema, context.logger));
  }
  running(id: string): void { this.activeSessions.add(id); const timer = this.timers.get(id); if (timer !== undefined) clearTimeout(timer); this.timers.delete(id); }
  idle(id: string): void {
    this.running(id);
    this.activeSessions.delete(id);
    if (!this.closing) this.schedule('scan', id, () => this.checkIdle(id, Date.now()));
    const minutes = this.knowledge.config.formation.finalizeIdleMinutes;
    if (this.closing || minutes === 0) return;
    // 配置允许较长空闲时间，分段等待避免平台计时器溢出后立即触发。
    const deadline = Date.now() + minutes * 60_000;
    const wait = () => {
      const remaining = deadline - Date.now();
      if (remaining > 0) { const timer = setTimeout(wait, Math.min(remaining, 2_147_483_647)); timer.unref(); this.timers.set(id, timer); }
      else { this.timers.delete(id); this.schedule('enqueue', id, async () => { await this.captures.prepare(id); return this.enqueue(id, 'finalize'); }); }
    };
    wait();
  }
  disposed(id: string): void {
    this.running(id); this.attached.delete(id);
    this.activeSessions.delete(id);
    if (!this.closing && this.knowledge.config.formation.finalizeOnDispose) this.schedule('enqueue', id, async () => { await this.captures.prepare(id); return this.enqueue(id, 'finalize'); });
  }
  async finalize(id: string): Promise<Job> { await this.flush(id); return this.enqueue(id, 'finalize'); }
  async recap(id: string): Promise<Job | null> {
    await this.flush(id);
    const state = await this.transcript.state(id);
    const until = this.activeSessions.has(id) ? Math.max(processedThrough(state), ...state.completedTurns) : state.lastSeenSeq;
    return this.enqueueNew(id, 'recap', 'manual', until);
  }
  async scan(now = Date.now()): Promise<void> { await this.pending; await this.scanTask; this.unavailable.clear(); await this.scanPending(now); }
  private async scanPending(now: number): Promise<void> {
    if (this.closing) return;
    await this.reconcilePendingArchives();
    for (const id of new Set([...await this.transcript.sessions(true), ...this.captures.ids()])) {
      if (this.closing) return;
      if ((this.unavailable.get(id) ?? 0) > now) continue;
      try { await this.checkIdle(id, now); } catch (error) {
        if (formationFault(error) === 'transcript_source') this.unavailable.set(id, now + 15 * 60_000);
        this.report('scan', id, error);
      }
    }
  }
  private async checkIdle(id: string, now: number): Promise<void> {
    if (!this.started || this.closing || this.activeSessions.has(id)) return;
    if ((this.unavailable.get(id) ?? 0) > now) return;
    await this.captures.prepare(id);
    await this.flushCompaction(id);
    await this.finishArchive(id);
    const state = await this.transcript.state(id);
    const trigger = idleTrigger(this.knowledge.config.formation, state, await this.transcript.read(id), now);
    if (trigger === undefined) return;
    const config = this.knowledge.config.llm;
    const route = config.provider && config.model ? { provider: config.provider, model: config.model } : state.lastRoute;
    if (route === undefined || this.routeReady !== undefined && !await this.routeReady(route)) return;
    if (!this.activeSessions.has(id)) await this.enqueueNew(id, 'recap', trigger);
  }
  async beginArchive(id: string, upper?: number): Promise<number | null> {
    await this.pending;
    if (!this.attached.has(id) && !this.captures.ids().includes(id) && !(await this.transcript.sessions(true)).includes(id)) return null;
    await this.flush(id);
    const state = await this.transcript.lifecycle(id, (current) => {
      current.archiveIntent = current.autoPaused && current.archivedThroughSeq !== null ? current.archivedThroughSeq : Math.min(upper ?? current.lastSeenSeq, current.lastSeenSeq);
    });
    return state.archiveIntent;
  }
  async cancelArchive(id: string): Promise<void> { await this.transcript.lifecycle(id, (state) => { state.archiveIntent = null; }); }
  async archived(id: string, upper: number): Promise<void> {
    this.archiveChecks.set(id, true);
    await this.recordArchive(id, upper);
    await this.flush(id);
    await this.finishArchive(id);
  }
  private async recordArchive(id: string, upper: number): Promise<void> {
    await this.transcript.lifecycle(id, (state) => {
      if (!state.autoPaused) { state.autoPaused = true; state.archivedThroughSeq = upper; state.archivePending = true; }
      state.archiveIntent = null;
    });
    this.archiveChecks.delete(id);
  }
  async reconcileArchives(archived: ReadonlySet<string>): Promise<void> {
    this.archiveView = new Set(archived);
    await this.pending;
    await this.reconcilePendingArchives();
    if (this.started) await this.scanPending(Date.now());
  }
  private async reconcilePendingArchives(): Promise<void> {
    if (this.archiveView !== undefined) {
      try {
        for (const id of await this.transcript.sessions(true)) this.archiveChecks.set(id, this.archiveView.has(id));
        this.archiveView = undefined;
      } catch (error) { this.report('scan', undefined, error); return; }
    }
    for (const [id, archived] of this.archiveChecks) {
      try {
        const state = await this.transcript.state(id);
        if (state.archiveIntent !== null) {
          if (archived) await this.recordArchive(id, state.archiveIntent); else await this.cancelArchive(id);
        } else if (archived && state.archivedThroughSeq === null) await this.recordArchive(id, state.lastSeenSeq);
        this.archiveChecks.delete(id);
      } catch (error) { this.report('replay', id, error); }
    }
  }
  private async finishArchive(id: string): Promise<void> {
    const state = await this.transcript.state(id);
    if (!state.archivePending || state.archivedThroughSeq === null) return;
    await this.enqueueNew(id, 'finalize', 'archive', state.archivedThroughSeq);
    await this.transcript.lifecycle(id, (current) => { current.archivePending = false; });
  }
  private async enqueueNew(id: string, kind: 'finalize' | 'recap', trigger: string, requestedUntil?: number): Promise<Job | null> {
    const state = await this.transcript.state(id);
    if (state.archiveIntent !== null || state.autoPaused && trigger !== 'archive' && trigger !== 'manual') return null;
    const untilSeq = Math.min(requestedUntil ?? state.lastSeenSeq, state.lastSeenSeq, state.autoPaused ? state.archivedThroughSeq ?? -1 : state.lastSeenSeq);
    const cursor = processedThrough(state);
    if (untilSeq <= cursor || !(await this.transcript.read(id)).some((entry) => entry.seq > cursor && entry.seq <= untilSeq && entry.text.trim() !== '')) return null;
    const existing = (await this.worker.queue.list()).find((job) => job.sessionId === id && (job.kind === kind || kind === 'recap' && job.kind === 'finalize') && typeof job.payload['untilSeq'] === 'number' && job.payload['untilSeq'] >= untilSeq && (job.state === 'queued' || job.state === 'running' || (job.state === 'failed' || job.state === 'cancelled')));
    if (existing !== undefined) return existing;
    return this.worker.enqueue(kind, { untilSeq, trigger }, id);
  }
  private async enqueue(id: string, kind: 'finalize' | 'recap', requestedUntil?: number): Promise<Job> {
    const state = await this.transcript.state(id);
    const untilSeq = Math.min(requestedUntil ?? state.lastSeenSeq, state.lastSeenSeq, state.archiveIntent ?? (state.autoPaused ? state.archivedThroughSeq ?? -1 : state.lastSeenSeq));
    const held = (await this.worker.queue.list()).find((job) => job.sessionId === id && (job.kind === 'recap' || job.kind === 'finalize') && (job.state === 'failed' || job.state === 'cancelled') && job.payload['untilSeq'] === untilSeq);
    return held ?? this.worker.enqueue(kind, { untilSeq }, id);
  }
  private async run(job: Job, control: JobControl): Promise<Job['result']> {
    const id = job.sessionId;
    const until = job.payload['untilSeq'];
    if (id === undefined || typeof until !== 'number' || !Number.isSafeInteger(until)) throw new JobError('validation', '形成任务缺少合法会话或区间。');
    await this.flush(id);
    await new FormationStore(this.knowledge.context()).recover(undefined, false);
    const state = await this.transcript.state(id);
    const fromSeq = processedThrough(state);
    const untilSeq = Math.min(until, state.lastSeenSeq, state.archiveIntent ?? (state.autoPaused ? state.archivedThroughSeq ?? -1 : state.lastSeenSeq));
    if (untilSeq <= fromSeq) {
      if (job.kind === 'finalize' && untilSeq >= 0) await this.transcript.advance(id, 'finalize', untilSeq);
      return { skipped: 'already_processed' };
    }
    const entries = (await this.transcript.read(id)).filter((entry) => entry.seq > fromSeq && entry.seq <= untilSeq);
    if (entries.length === 0) throw new JobError('transcript', '待处理区间的会话投影缺失；已保留任务，请检查本地 transcript 后重试。');
    const { claims: analysisClaims } = await this.knowledge.snapshot();
    const occupiedIds = new Set<string>(analysisClaims.map((entity) => entity.id));
    const configured = this.knowledge.config.llm;
    const route = configured.provider && configured.model ? { provider: configured.provider, model: configured.model } : state.lastRoute;
    // 会话任务只能使用自身已记录路由；全局 last_route 留给后续无会话任务。
    if (route === undefined) throw new JobError('route', '没有本会话的 request/header 路由。请先完成一次会话请求，或配置 llm.provider 和 llm.model，然后用 /acn-status retry 重试。');
    const context = this.knowledge.context();
    const system = this.render('session_recap.j2', {});
    const prepared: PreparedFormation = { claims: [], disputes: [], usedClaimIds: [], warnings: [] };
    const visible = new Map(analysisClaims.filter((claim) => claim.status !== 'deprecated').map((claim) => [claim.id, claim]));
    const changed = new Map<string, (typeof analysisClaims)[number]>();
    const analyze = async (part: Fragment[], budget: number): Promise<void> => {
      control.signal.throwIfAborted();
      const ids = recapClaimIds(part.map((entry) => entry.text));
      const references = new Set<string>(ids);
      const ordered = rankedClaims([...visible.values()], part.map((entry) => entry.text).join('\n'), references, changed);
      let remaining = budget;
      const local = ordered.filter((claim) => {
        const size = Buffer.byteLength(JSON.stringify(claim)) + 1;
        // 本轮已生成的草稿始终可见，后段证据可以更正前段结论。
        if (size > remaining && !changed.has(claim.id)) return false;
        remaining -= size;
        return true;
      });
      const input = JSON.stringify({ instruction: '根据本段真实任务证据形成可复用知识；没有有价值的新增或更新时返回空数组。', transcript_projection: { complete_history: false, from_seq_exclusive: part[0]?.seq === entries[0]?.seq ? fromSeq : (part[0]?.seq ?? fromSeq + 1) - 1, until_seq_inclusive: part.at(-1)?.seq, excluded: ['system_instructions', 'catalog_injection', 'compaction_replacement', 'reasoning', 'private_memory', 'run_code_wrapper'], tool_results: part.some((entry) => entry.partial) ? 'fragment' : 'complete_public_results', legacy_tool_result_completeness: 'unknown' }, transcript: part.map((entry) => ({ role: entry.type, content: entry.text, ...(entry.partial ? { partial: true } : {}), ...(entry.projection === undefined ? {} : { projection: entry.projection }) })), local_claims: local });
      let result: PreparedFormation;
      try {
        result = await structuredCall({ backend: this.backend, context, config: configured, route, jobId: job.id, system, input, schema: RecapOutputSchema,
          splitOnOutputLimit: part.length > 1 || part.reduce((bytes, entry) => bytes + Buffer.byteLength(entry.text), 0) > 1024,
          parse: (value) => prepareFormation(value, context.agentId, local, ids, undefined, { occupiedIds }), signal: control.signal });
      } catch (error) {
        if (!(error instanceof JobError) || !['request_size', 'context_limit', 'structured_output_limit'].includes(error.kind)) throw error;
        const halves = bisect(part);
        // 固定提示词或输出预留本身超限时，停止缩分并保留游标。
        if (error.kind !== 'structured_output_limit' && local.some((claim) => !changed.has(claim.id)) && (!halves || Buffer.byteLength(input) < 8192)) {
          await analyze(part, 0);
          return;
        }
        if (!halves) throw error;
        const smaller = Math.floor(budget / 2);
        for (const half of halves) await analyze(half, smaller);
        return;
      }
      reuseDuplicates(result, visible);
      for (const claim of result.claims) { changed.set(claim.id, claim); visible.set(claim.id, claim); }
      for (const entity of [...result.claims, ...result.disputes]) occupiedIds.add(entity.id);
      prepared.disputes.push(...result.disputes);
      for (const id of result.usedClaimIds) if (!prepared.usedClaimIds.includes(id)) prepared.usedClaimIds.push(id);
      prepared.warnings.push(...result.warnings);
    };
    for (const part of segments(entries, 192 * 1024)) await analyze(part, 64 * 1024);
    prepared.claims = [...changed.values()];
    control.signal.throwIfAborted();
    if (job.kind === 'recap') {
      const jobs = await this.worker.queue.list();
      for (const candidate of jobs) {
        if (candidate.kind === 'finalize' && candidate.sessionId === id && this.worker.queue.covers(candidate, job) && this.worker.canRun(candidate) &&
          !await this.worker.queue.formationBlocked(candidate, jobs)) throw new Preempted();
      }
    }
    const task = entries.filter((entry) => entry.type === 'user').map((entry) => entry.text).join('\n') || '本段会话知识复盘';
    return this.knowledge.applyFormation({ sessionId: id, jobId: job.id, kind: job.kind === 'recap' ? 'recap' : 'finalize', fromSeq, untilSeq, analysisClaims, prepared, task }, control);
  }
  close(): Promise<void> {
    this.closeTask ??= this.finishClose();
    return this.closeTask;
  }
  private async finishClose(): Promise<void> {
    this.closing = true;
    if (this.scanner !== undefined) clearInterval(this.scanner);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    try {
      await this.scanTask;
      await this.pending;
      if (this.knowledge.config.formation.finalizeOnDispose) for (const id of this.attached) {
        try { await this.captures.prepare(id); await this.enqueue(id, 'finalize'); }
        // 卸载不能因单会话持久化故障中断后续资源清理；原日志仍是下次恢复依据。
        catch (error) { this.report('enqueue', id, error); }
      }
    } finally { for (const unregister of this.unregister) unregister(); if (this.ownsWorker) await this.worker.close(); }
  }
}
