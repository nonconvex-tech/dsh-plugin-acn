// 验证分页覆盖、任务知悉、恢复边界和脱敏信息。模型输出只使用测试数据。
import fs from 'node:fs/promises';
import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sampleClaim } from '../knowledge-fixtures.js';
import { arbitrationMessage, emptyInternalize, inboxMessage, inboxFixture } from '../team/helpers.js';
import { newDraft } from '../formation/helpers.js';
import { rankedClaims, reuseDuplicates } from '../../src/formation/relevance.js';
import { ClaimIdSchema, InboxIdSchema } from '../../src/protocol/ids.js';
import { analyzeInbox } from '../../src/inbox/pages.js';
import { InboxEffectStore } from '../../src/inbox/effects.js';
import { StoreError, storageFailure } from '../../src/store/errors.js';
import { JobError } from '../../src/worker/types.js';
import { JobQueue } from '../../src/worker/queue.js';
import { PresentationStore } from '../../src/store/presentation.js';
import { allActivities } from '../../src/activities.js';
import { claimInput } from '../../src/dream/candidates.js';

const claims = Array.from({ length: 800 }, (_, i) => sampleClaim({ id: ClaimIdSchema.parse('claim_' + (i + 1).toString(16).padStart(8, '0')) }));
describe('large personal libraries', () => {
  it('ranks bilingual local matches, keeps exact references and reuses identical claims', () => {
    const target = sampleClaim({ id: ClaimIdSchema.parse('claim_aaaaaaaa'), name: '任务回传 job_dispatch', scope: '会话调度' });
    expect(rankedClaims([...claims, target], '调度的回传 job_dispatch', new Set(), new Map())[0]).toBe(target);
    const prior = sampleClaim();
    expect(rankedClaims([target, prior], '任务回传', new Set([prior.id]), new Map())[0]).toBe(prior);
    const draft = { claims: [{ ...prior, id: target.id }], usedClaimIds: [], warnings: [], disputes: [] };
    reuseDuplicates(draft, new Map([[prior.id, prior]]));
    expect(draft.claims).toEqual([]); expect(draft.usedClaimIds).toEqual([prior.id]);
    const first = claimInput(claims, 8000).loaded.map((c) => c.id);
    expect(first.length).toBeGreaterThan(0);
    expect(claimInput(claims, 8000, first).loaded.every((c) => !first.includes(c.id))).toBe(true);
  });
  it('covers every local claim after splitting messages and coalesces equivalent proposals', async () => {
    const seen = new Set<string>(); const agent = sampleClaim().holder;
    const batch = [inboxMessage(), inboxMessage({ id: InboxIdSchema.parse('inbox_00000002') })];
    const result = await analyzeInbox(agent, batch, claims, (messages, local) => {
      if (messages.length > 1 || local.length > 100) throw new JobError('context_limit', 'window');
      for (const m of messages) for (const c of local) seen.add(m.id + c.id);
      return Promise.resolve({ ...emptyInternalize(), new_claims: [{ ...newDraft(), source_claim_ids: [inboxMessage().policy.id] }] });
    }, new AbortController().signal);
    expect(seen.size).toBe(1600); expect(result.claims).toHaveLength(1);
  });
  it('pins direct evidence and refuses a partial result if the remaining page cannot fit', async () => {
    const primary = sampleClaim(); const input = [primary, ...claims.slice(4, 12)];
    let calls = 0;
    await expect(analyzeInbox(primary.holder, [arbitrationMessage(primary)], input, (_batch, local) => {
      calls++; expect(local.some((item) => item.id === primary.id)).toBe(true);
      if (calls !== 2) throw new JobError('request_size', '413');
      return Promise.resolve(emptyInternalize());
    }, new AbortController().signal)).rejects.toMatchObject({ kind: 'request_size' });
    expect(calls).toBeGreaterThan(2);
  });
  it('ties attention to a job version, preserves totals and retains the failure history', async () => {
    const f = await inboxFixture(() => Promise.resolve({ text: '{}' }));
    try {
      const context = f.knowledge.context(); const queue = new JobQueue(context);
      const job = await queue.enqueue('inbox', {});
      await queue.settle(job, 'failed', { attempts: 2, lastError: 'old', lastErrorKind: 'storage' });
      const rows = () => allActivities(f.knowledge).then((items) => items.find((item) => item.id === job.id));
      const row = await rows();
      expect(row).toMatchObject({ requiresAttention: true, dismissible: true });
      if (!row) throw new Error('missing job');
      const presentation = new PresentationStore(context);
      await presentation.acknowledge(row.id, row.updatedAt);
      expect((await rows())?.requiresAttention).toBe(true);
      await presentation.acknowledge('dismissed-' + row.id, row.updatedAt);
      expect(await rows()).toMatchObject({ requiresAttention: false, state: 'failed' });
      const next = await queue.retry(job.id);
      await queue.settle(next, 'succeeded', { attempts: 1, result: { warnings: ['maintainer POST /claims/upload: unavailable'] } });
      expect(await rows()).toMatchObject({ attempts: 1, totalAttempts: 3, requiresAttention: false });
    } finally { await f.close(); }
  });
  it('identifies the broken receipt without logging the old body or path', async () => {
    const f = await inboxFixture(() => Promise.resolve({ text: '{}' }));
    try {
      const context = f.knowledge.context(); const path = context.paths.inboxEffect(inboxMessage().id);
      await fs.mkdir(dirname(path), { recursive: true }); await fs.writeFile(path, 'private-value: [');
      await expect(new InboxEffectStore(context).recover()).rejects.toThrow();
      expect(f.warnings.join(' ')).toContain('record=inbox_00000001');
      expect(f.warnings.join(' ')).not.toContain(path);
      expect(f.warnings.join(' ')).not.toContain('private-value');
    } finally { await f.close(); }
  });
  it.each([['EBUSY', 'storage_busy'], ['EACCES', 'storage_permission'], ['ENOSPC', 'storage_space'], ['ENOENT', 'storage_io']])('preserves %s without storing private content', (code, kind) => {
    const detail = storageFailure(new StoreError('io', 'private-value', { cause: Object.assign(new Error('private-value'), { code }) }));
    expect(detail.kind).toBe(kind); expect(detail.message).not.toContain('private-value');
  });
});
