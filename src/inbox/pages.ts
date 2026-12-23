// 仅在模型确认装不下时二分。分页结果先验证各自权限，再合成一次领域提交。
import type { z } from 'zod';
import type { Claim } from '../protocol/claim.js';
import type { AgentId } from '../protocol/ids.js';
import type { InboxMessage } from '../protocol/inbox.js';
import { JobError } from '../worker/types.js';
import { inboxContext, InternalizeOutputSchema, prepareInbox } from './prepare.js';

type Draft = z.infer<typeof InternalizeOutputSchema>;
type Analyze = (messages: InboxMessage[], claims: Claim[], part: boolean) => Promise<Draft>;

function combine(pages: Draft[]): Draft {
  const result: Draft = { new_claims: [], updated_claims: [], new_disputes: [] };
  const added = new Map<string, string>();
  const disputed = new Map<string, string>();
  for (const page of pages) {
    const replace = new Map<string, string>();
    let next = result.new_claims.length;
    const selected = page.new_claims.filter((item) => {
      const fingerprint = JSON.stringify({ ...item, id: '', source_claim_ids: [...item.source_claim_ids].sort() });
      const shared = !/\$new_/.test(fingerprint);
      const previous = shared ? added.get(fingerprint) : undefined;
      const id = previous ?? '$new_claim_' + next++ + '$';
      replace.set(item.id, id);
      if (shared) added.set(fingerprint, id);
      return previous === undefined;
    });
    let disputeIndex = result.new_disputes.length;
    const fresh = page.new_disputes.filter((item) => {
      const fingerprint = JSON.stringify({ ...item, id: '', claims: [...item.claims].map((id) => replace.get(id) ?? id).sort() });
      const previous = disputed.get(fingerprint);
      const id = previous ?? '$new_dispute_' + disputeIndex++ + '$';
      replace.set(item.id, id);
      disputed.set(fingerprint, id);
      return previous === undefined;
    });
    const remapped = InternalizeOutputSchema.parse(JSON.parse(JSON.stringify({ ...page, new_claims: selected, new_disputes: fresh }),
      (_key, value: unknown) => typeof value === 'string' ? value.replace(/\$new_(?:claim|dispute)_\d+\$/g, (id) => replace.get(id) ?? id) : value));
    result.new_claims.push(...remapped.new_claims);
    result.new_disputes.push(...remapped.new_disputes);
    for (const update of remapped.updated_claims) {
      const previous = result.updated_claims.find((row) => row.id === update.id);
      if (!previous) result.updated_claims.push(update);
      else if (JSON.stringify(previous) !== JSON.stringify(update)) throw new JobError('inbox_conflict', '不同批次对同一条知识的修改不一致，已保留全部收件。请复核后重试。');
    }
  }
  return result;
}
export async function analyzeInbox(agent: AgentId, messages: InboxMessage[], claims: Claim[], analyze: Analyze, signal: AbortSignal) {
  const pages: Draft[] = [];
  async function visit(batch: InboxMessage[], local: Claim[], partial: boolean): Promise<void> {
    signal.throwIfAborted();
    try {
      const page = await analyze(batch, local, partial);
      // 在单条仲裁批次中自动补全的来源必须沿用，合并批次时不得重新推断。
      if (batch.length === 1 && batch[0]?.message_type === 'claim_attribute_update') {
        const id = batch[0].policy.id;
        for (const item of [...page.new_claims, ...page.updated_claims]) if (!item.source_claim_ids.includes(id)) item.source_claim_ids.push(id);
      }
      pages.push(page);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof JobError && ['context_limit', 'request_size', 'structured_output_limit'].includes(error.kind))) throw error;
      if (batch.length > 1) {
        const mid = Math.floor(batch.length / 2);
        await visit(batch.slice(0, mid), local, true);
        await visit(batch.slice(mid), local, true);
        return;
      }
      const { directIds, editable } = inboxContext(agent, batch, local);
      const pinned = editable.filter((item) => directIds.has(item.id));
      const rest = editable.filter((item) => !directIds.has(item.id));
      if (rest.length < 2) throw error;
      const mid = Math.floor(rest.length / 2);
      await visit(batch, pinned.concat(rest.slice(0, mid)), true);
      await visit(batch, pinned.concat(rest.slice(mid)), true);
    }
  }
  await visit(messages, claims, false);
  signal.throwIfAborted();
  return prepareInbox(pages.length === 1 ? pages[0] : combine(pages), agent, messages, claims);
}
