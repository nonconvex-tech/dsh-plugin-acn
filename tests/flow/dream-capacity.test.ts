// 用预设的语义决策驱动长任务，检验上下文轮换、实际提交数量和模型总额度。
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { ClaimStore } from '../../src/store/claims.js';
import { ClaimIdSchema } from '../../src/protocol/ids.js';
import { claimInput } from '../../src/dream/candidates.js';
import { sampleClaim } from '../knowledge-fixtures.js';
import { consolidationDraft } from '../dream/helpers.js';
import { applyValidated, finishDream } from '../dream/autonomous-helpers.js';
import { ScriptAdapter, toolResponse } from './adapter.js';
import { flowHarness } from './harness.js';

const options = { dream: true, config: { llm: { provider: 'mock', model: 'mock' }, dream: { minChangedClaims: 1000 } } };
async function run(f: Awaited<ReturnType<typeof flowHarness>>) {
  const job = await f.ctx.acnDream.request();
  const queue = f.knowledge.jobs?.queue;
  for (let i = 0; i < 1800; i++) {
    const current = await queue?.read(job.id);
    if (current?.state === 'failed') throw new Error(current.lastError ?? current.lastErrorKind);
    if (current?.state === 'succeeded') return current;
    await delay(100);
  }
  throw new Error('Dream did not terminate');
}
it('shares 100 exploration and 8 closing admissions across all child contexts', async () => {
  const adapter = new ScriptAdapter([...Array.from({ length: 107 }, (_, i) => toolResponse('inspect' + i, 'dream_read_draft', {})), finishDream()]);
  const f = await flowHarness(adapter, options);
  try {
    expect((await run(f)).result).toMatchObject({ modelSteps: 100, wrapUpSteps: 8 });
    expect(adapter.requests).toHaveLength(108);
  } finally { await f.close(); }
}, 190000);

it('reduces 201 long claims to 120 without replaying applied groups', async () => {
  const sample = Array.from({ length: 201 }, (_, i) => sampleClaim({
    id: ClaimIdSchema.parse('claim_' + (i + 1).toString(16).padStart(8, '0')), name: 'report_rule_' + i,
    scope: 'reports/' + (i < 108 ? Math.floor(i / 4) : i),
    statement: ('第' + Math.floor(i / 4) + '类报表记录' + ['日期', '币种', '金额', '单位'][i % 4] + '。' + '校对填报字段，判断适用区间。'.repeat(23)).slice(0, 280),
    evidence_summary: '字段清单。'.repeat(24),
  }));
  const visible = new Set(claimInput(sample).loaded.map((c) => c.id));
  const script: ConstructorParameters<typeof ScriptAdapter>[0] = [];
  for (let g = 0; g < 27; g++) {
    const input = sample.slice(g * 4, g * 4 + 4);
    const group_id = 'part' + g;
    const group = consolidationDraft(input);
    const changes = group.operations[0]?.changes;
    if (!changes) throw new Error('Missing draft');
    changes.statement = '第' + g + '类报表记录日期、币种、金额和单位。校对填报字段，判断适用区间。';
    changes.evidence_summary = '字段清单。';
    const reads = input.filter((c) => !visible.has(c.id));
    if (reads.length) {
      const step = reads.flatMap((c, i) => toolResponse('read' + c.id, 'read_claim', { id: c.id }).filter((x) => x.type !== 'finish' && x.type !== 'usage').map((x) => ({ ...x, index: i })));
      script.push([...step, { type: 'finish', reason: { kind: 'tool-calls' } }]);
    }
    script.push(toolResponse('stage' + g, 'dream_stage_group', { group_id, group }), toolResponse('check' + g, 'dream_validate', { group_id }), applyValidated);
  }
  script.push(finishDream());
  const adapter = new ScriptAdapter(script, 256_000);
  const f = await flowHarness(adapter, options);
  try {
    const store = new ClaimStore(f.knowledge.context());
    for (const claim of sample) await store.write(claim);
    const job = await run(f);
    expect(job.result).toMatchObject({ beforeCount: 201, afterCount: 120, targetCount: 120, mergedGroups: 27, reviewedCount: 108 });
    expect((await f.knowledge.dreamStore().progress(job.id))?.autonomy?.epoch).toBeGreaterThan(0);
    expect((await store.list()).filter((c) => c.status !== 'deprecated')).toHaveLength(120);
    expect(adapter.requests.length).toBeLessThanOrEqual(100);
  } finally { await f.close(); }
}, 200000);
