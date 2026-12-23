// 会话目录冻结落盘；仅在消息实际准入后推进变化游标，避免取消导致漏报。
import { abortable } from '../llm/structured.js';
import { z } from 'zod';
import { nowSeconds } from '../protocol/time.js';
import { SessionStateStore, VersionedDocumentSchema } from '../store/session-state.js';
import type { AcnKnowledge } from './service.js';
import type { ScopesOverviewSnapshot } from '../protocol/router.js';
import { catalogWithOverview, formatScopeOverview, renderCatalog } from './catalog.js';
import { ClaimIndexSchema, changeNotice, claimIndex } from './changes.js';
import { KnowledgeBusy } from './alignment.js';
import { LockTimeoutError, StoreError, storageFailure } from '../store/errors.js';

const VersionSchema = z.object({ claimsDigest: z.string() });
const CatalogSchema = z.object({ text: z.string(), scopeOverview: z.string().optional(), knowledgeVersion: VersionSchema, createdAt: z.string(), baseline: ClaimIndexSchema });
export const KnowledgeSessionStateSchema = z.object({
  schemaVersion: z.literal(1), catalog: CatalogSchema.optional(),
  lastNotifiedVersion: VersionSchema.optional(), knownClaims: ClaimIndexSchema.optional(), seenSourceIds: z.array(z.string()).optional(),
});
export type KnowledgeSessionState = z.infer<typeof KnowledgeSessionStateSchema>;
export interface ChangeAdmission { text: string; version: { claimsDigest: string }; knownClaims: z.infer<typeof ClaimIndexSchema> }

export class KnowledgeSessions {
  private readonly store: SessionStateStore;
  private readonly overviewRequests = new Map<string, AbortController>();
  private readonly states = new Map<string, KnowledgeSessionState>();
  private readonly writes = new Map<string, Promise<void>>();
  constructor(readonly knowledge: AcnKnowledge) { this.store = new SessionStateStore(knowledge.context()); }
  async freeze(id: string, source: 'startup' | 'clear' | 'resume' | 'compact', parentId?: string, fetchOverview: boolean | 'background' = true, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.flush(id);
    const stored = await this.store.read(id);
    let state = KnowledgeSessionStateSchema.parse(stored ?? { schemaVersion: 1 });
    // 已冻结的目录按原样恢复。回写同一份旧快照会争抢会话锁，还可能覆盖并发更新的通知游标。
    if (state.catalog !== undefined && (source === 'resume' || source === 'compact')) {
      signal?.throwIfAborted();
      this.states.set(id, state);
      return;
    }
    if (state.catalog === undefined && parentId !== undefined && source !== 'clear') {
      await this.flush(parentId);
      const parent = KnowledgeSessionStateSchema.parse(await this.store.read(parentId) ?? { schemaVersion: 1 });
      if (parent.catalog !== undefined) {
        state = { ...state, catalog: parent.catalog, knownClaims: parent.knownClaims ?? parent.catalog.baseline, seenSourceIds: parent.seenSourceIds ?? [] };
        // fork 可能截取父会话较早的历史，不能继承父会话后来推进的通知游标。
        delete state.lastNotifiedVersion;
      }
    }
    let refreshInBackground = false;
    if (state.catalog === undefined || source === 'clear' || (source === 'startup' && parentId === undefined)) {
      if (source === 'resume' || source === 'compact') this.knowledge.logger.warn('Missing session Claim catalog; creating a new baseline.');
      const snapshot = await this.knowledge.snapshot(signal);
      const baseline = claimIndex(snapshot.claims);
      state = { ...state, catalog: { text: renderCatalog(snapshot.claims, this.knowledge.config.catalog), knowledgeVersion: snapshot.version, createdAt: nowSeconds(), baseline }, lastNotifiedVersion: snapshot.version, knownClaims: baseline, seenSourceIds: source === 'clear' ? [] : state.seenSourceIds ?? [] };
      const team = this.knowledge.team;
      this.overviewRequests.get(id)?.abort();
      refreshInBackground = fetchOverview === 'background';
      if (fetchOverview === true && team !== null && state.catalog !== undefined) {
        try {
          const overview = await team.request('router', () => team.router.overview(signal));
          state.catalog.scopeOverview = formatScopeOverview(overview, this.knowledge.config.catalog.maxChars);
        } catch { signal?.throwIfAborted(); state.catalog.text = Array.from(`${state.catalog.text}\n\n团队概览不可用。可调用 consult_router，参数为 {"mode":"overview"}，重新获取概览。`).slice(0, this.knowledge.config.catalog.maxChars).join(''); }
      }
    }
    signal?.throwIfAborted();
    const saved = await this.store.update(id, (current) => VersionedDocumentSchema.parse({ ...current, ...state }), signal);
    signal?.throwIfAborted();
    this.states.set(id, KnowledgeSessionStateSchema.parse(saved));
    const team = this.knowledge.team;
    if (refreshInBackground && team) {
      const controller = new AbortController();
      this.overviewRequests.set(id, controller);
      const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      void team.request('router', () => team.router.overview(requestSignal))
        .then((overview) => this.addOverview(id, overview, requestSignal))
        .catch(() => { if (!requestSignal.aborted) this.knowledge.logger.debug('Team overview unavailable; continuing with local Claims.'); })
        .finally(() => { if (this.overviewRequests.get(id) === controller) this.overviewRequests.delete(id); });
    }

  }
  async addOverview(id: string, overview: ScopesOverviewSnapshot, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.states.get(id)?.catalog) return;
    const scopeOverview = formatScopeOverview(overview, this.knowledge.config.catalog.maxChars);
    const saved = await this.store.update(id, (current) => {
      const catalog = current && KnowledgeSessionStateSchema.parse(current).catalog;
      if (!current || !catalog) throw new Error('Missing session Claim catalog.');
      return { ...current, catalog: { ...catalog, scopeOverview } };
    }, signal);
    signal.throwIfAborted();
    this.states.set(id, KnowledgeSessionStateSchema.parse(saved));
  }
  catalog(id: string): string {
    const catalog = this.states.get(id)?.catalog;
    if (!catalog?.scopeOverview) return catalog?.text ?? '';
    const count = Object.values(catalog.baseline).filter((claim) => claim.status !== 'deprecated').length;
    return catalogWithOverview(catalog.text, count, catalog.scopeOverview, this.knowledge.config.catalog.maxChars);
  }
  async prepare(id: string, signal?: AbortSignal): Promise<ChangeAdmission | null> {
    const budget = AbortSignal.timeout(400);
    const stop = signal ? AbortSignal.any([signal, budget]) : budget;
    try { return await abortable(this.changes(id, stop), stop); }
    catch (error) {
      signal?.throwIfAborted();
      if (!budget.aborted) throw error;
      this.knowledge.logger.debug('Knowledge change notification deferred.');
      return null;
    }
  }
  private async changes(id: string, signal: AbortSignal): Promise<ChangeAdmission | null> {
    signal?.throwIfAborted();
    await this.flush(id);
    const state = this.states.get(id);
    if (state?.catalog === undefined) return null;
    // 增量通知不阻断前台；仅重试瞬时冲突，不等待其他进程持锁，也不推进通知游标。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      signal?.throwIfAborted();
      try {
        const snapshot = await this.knowledge.snapshot(signal, 0); signal?.throwIfAborted();
        if (snapshot.version.claimsDigest === state.lastNotifiedVersion?.claimsDigest) return null;
        const current = claimIndex(snapshot.claims);
        return { text: changeNotice(snapshot.version.claimsDigest, state.catalog.baseline, current, state.knownClaims ?? state.catalog.baseline), version: snapshot.version, knownClaims: { ...state.knownClaims, ...current } };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof KnowledgeBusy || error instanceof LockTimeoutError) continue;
        // 已有同一身份的冻结目录。增量读取失败只撤回本次通知，存储层继续拒绝不完整的读写。
        if (error instanceof StoreError && (error.kind === 'decode' || error.kind === 'conflict')) {
          this.knowledge.logger.warn('ACN change notification unavailable code=' + storageFailure(error).kind);
          return null;
        }
        throw error;
      }
    }
    this.knowledge.logger.debug('Knowledge refresh deferred while a local commit is busy.'); return null;
  }
  admitted(id: string, notice: ChangeAdmission): void {
    const previous = this.writes.get(id) ?? Promise.resolve();
    const write = previous.then(async () => {
      const saved = await this.store.update(id, (current) => ({ ...current, schemaVersion: 1, lastNotifiedVersion: notice.version, knownClaims: notice.knownClaims }));
      this.states.set(id, KnowledgeSessionStateSchema.parse(saved));
    }).catch(() => { this.knowledge.logger.warn('Could not persist the session Claim notice cursor; it will be retried.'); });
    this.writes.set(id, write);
  }
  async flush(id?: string): Promise<void> {
    if (id !== undefined) await this.writes.get(id);
    else await Promise.all(this.writes.values());
  }
  // 调用方在 flush 后可同步释放缓存，使归属检查与改绑之间没有异步间隙。
  stopOverviews(): void { for (const request of this.overviewRequests.values()) request.abort(); this.overviewRequests.clear(); }
  clear(id: string): void { this.overviewRequests.get(id)?.abort(); this.overviewRequests.delete(id); this.states.delete(id); this.writes.delete(id); }
  async forget(id: string): Promise<void> { await this.flush(id); this.clear(id); }
}
