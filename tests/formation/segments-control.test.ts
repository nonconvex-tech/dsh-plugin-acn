import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { emptyOutput, formationFixture, newDraft, waitJob } from './helpers.js';
import { ClaimStore } from '../../src/store/claims.js';
import { sampleClaim } from '../knowledge-fixtures.js';
import type { Claim } from '../../src/protocol/claim.js';
import { JobQueue } from '../../src/worker/queue.js';

import { JobError } from '../../src/worker/types.js';
import { outputControls } from '../../src/llm/budget.js';

it('limits background output by the selected route and reserves room to answer', () => {
  expect(outputControls(131072, { context: { contextWindow: 1000000, maxOutputTokens: 131072 } }, 'input', '')).toEqual({ maxTokens: 131072 });
  expect(outputControls(131072, { context: { contextWindow: 1000000, maxOutputTokens: 65536 }, defaultMaxTokens: 32768 }, '', '')).toEqual({ maxTokens: 32768 });
  expect(outputControls(131072, { context: { contextWindow: 1000000 } }, '', '')).toEqual({});
  expect(() => outputControls(131072, { context: { contextWindow: 8192 } }, 'x'.repeat(22000), '')).toThrow();
});

const route = { provider: 'example', model: 'example' };
const response = { text: JSON.stringify(emptyOutput()) };
it.each([413, 'CONTEXT_WINDOW_EXCEEDED', 'MAX_TOKENS'])('subdivides large input after %s without losing text or advancing early', async (failure) => {
  const pieces: string[] = []; let rejected = 0;
  const source = 'long会话🧪'.repeat(29000);
  const f = await formationFixture(async (_route, _system, input, max) => {
    expect(max).toBe(131072);
    if (Buffer.byteLength(input) > 34000) {
      rejected++;
      if (failure === 'MAX_TOKENS') throw new JobError('structured_output_limit', 'Limited output');
      throw Object.assign(new Error('Rejected test request'), typeof failure === 'number' ? { status: failure } : { code: failure });
    }
    const part = JSON.parse(input) as { transcript: { content: string }[] };
    pieces.push(...part.transcript.map((row) => row.content));
    expect((await f.formation.transcript.state('long')).recappedThroughSeq).toBe(-1);
    return response;
  });
  try {
    await f.formation.start();
    f.formation.capture('long', { route, entry: { seq: 240, type: 'tool_result', text: source } });
    const job = await f.formation.recap('long');
    if (!job) throw new Error('Expected recap');
    await waitJob(f.formation.worker.queue, job.id);
    expect(rejected).toBeGreaterThan(0);
    expect(pieces.length).toBeGreaterThan(2);
    expect(pieces.join('')).toBe(source);
    expect((await f.formation.transcript.state('long')).recappedThroughSeq).toBe(240);
  } finally { await f.close(); }
});
it('cancels an active second segment, holds the next range across recovery, and skips only on confirmation', async () => {
  let calls = 0;
  const inputs: string[] = [];
  const f = await formationFixture(async (_route, _system, input, _max, signal) => {
    inputs.push(input);
    if (++calls === 2) await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Call aborted')), { once: true }));
    return response;
  });
  const q = f.formation.worker.queue;
  try {
    await f.formation.start();
    f.formation.capture('chat', { route, entry: { seq: 240, type: 'user', text: 'early '.repeat(64000) } });
    const job = await f.formation.recap('chat');
    if (!job) throw new Error('Expected recap');
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 5000 });
    f.formation.capture('chat', { route, entry: { seq: 500, type: 'user', text: 'later range' } });
    const next = await f.formation.recap('chat');
    if (!next) throw new Error('Expected next recap');
    const running = await q.read(job.id);
    if (!running) throw new Error('Expected a running task');
    await q.controlFormation(job.id, 'cancel_recap', running.updatedAt);
    const stopped = await waitJob(q, job.id, 'cancelled');
    const reopened = new JobQueue(f.knowledge.context());
    expect((await reopened.read(next.id))?.state).toBe('queued');
    expect(await reopened.claim(new Set(['recap']))).toBeNull();
    expect((await f.formation.transcript.state('chat')).recappedThroughSeq).toBe(-1);
    expect((await f.formation.transcript.read('chat')).map((entry) => entry.seq)).toEqual([240, 500]);
    await reopened.controlFormation(job.id, 'skip_recap', stopped.updatedAt);
    expect((await reopened.read(job.id))?.state).toBe('skipped');
    await waitJob(q, next.id);
    expect(inputs.at(-1)).toContain('later range');
    expect(inputs.at(-1)).not.toContain('early early');
    expect((await f.formation.transcript.state('chat')).recappedThroughSeq).toBe(500);
  } finally { await f.close(); }
});

it('allows an explicit retry through a duplicate terminal boundary while holding later work', async () => {
  const f = await formationFixture(() => Promise.resolve(response));
  const q = f.formation.worker.queue;
  try {
    for (const trigger of ['first', 'second']) {
      const job = await q.enqueue('recap', { untilSeq: 240, trigger }, 'chat');
      await q.settle(job, 'failed', { nextRunAt: Date.now() + 3600000 });
    }
    const [first] = await q.list();
    if (!first) throw new Error('Missing failed job');
    await q.enqueue('recap', { untilSeq: 500 }, 'chat');
    expect(await q.claim(new Set(['recap']))).toBeNull();
    await q.retry(first.id);
    const running = await q.claim(new Set(['recap']));
    expect(running?.id).toBe(first.id);
    if (!running) throw new Error('Expected a running task');
    await q.controlFormation(running.id, 'cancel_recap', running.updatedAt);
    expect((await q.read(first.id))?.nextRunAt).toBeUndefined();
  } finally { await f.close(); }
});

it('keeps an overlapping prepared commit recoverable and skips damaged shards only in the confirmed range', async () => {
  const f = await formationFixture(() => Promise.resolve(response));
  const q = f.formation.worker.queue;
  const paths = f.knowledge.context().paths;
  try {
    const job = await q.enqueue('finalize', { untilSeq: 240 }, 'chat');
    await q.settle(job, 'failed');
    const failed = await q.read(job.id);
    if (!failed) throw new Error('Missing failed job');
    const checkpoint = paths.finalizeCheckpoint('chat');
    await fs.mkdir(dirname(checkpoint), { recursive: true });
    await fs.writeFile(checkpoint, JSON.stringify({ schemaVersion: 1, sessionId: 'chat', jobId: 'other', kind: 'finalize',
      fromSeq: -1, untilSeq: 240, status: 'prepared', analysisClaims: [], preparedClaims: [], appliedClaims: [], disputes: [], trace: null, warnings: [] }));
    await expect(q.controlFormation(job.id, 'skip_recap', failed.updatedAt)).rejects.toMatchObject({ kind: 'validation' });
    expect((await f.formation.transcript.state('chat')).recappedThroughSeq).toBe(-1);
    await fs.unlink(checkpoint);
    const dir = paths.transcriptPending('chat');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, '240.json'), '{');
    await fs.writeFile(join(dir, '500.json'), JSON.stringify({ seq: 500, type: 'user', text: 'retained' }));
    await q.controlFormation(job.id, 'skip_recap', failed.updatedAt);
    expect((await q.read(job.id))?.state).toBe('skipped');
    expect(await f.formation.transcript.read('chat')).toEqual([{ seq: 500, type: 'user', text: 'retained' }]);
  } finally { await f.close(); }
});

it('lets a later segment correct a staged claim when the previous catalog fills the budget', async () => {
  let calls = 0;
  const draft = newDraft();
  const f = await formationFixture((_route, _system, input) => {
    const { local_claims: local } = JSON.parse(input) as { local_claims: Claim[] };
    if (++calls === 1) return Promise.resolve({ text: JSON.stringify({ ...emptyOutput(), new_claims: [draft] }) });
    const previous = local.find((row) => row.name === draft.name);
    expect(previous).toBeDefined();
    return Promise.resolve({ text: JSON.stringify({ ...emptyOutput(), updated_claims: [{ ...draft, id: previous?.id, status: 'active', statement: 'Use only the verified corrected boundary.' }] }) });
  });
  try {
    const claims = new ClaimStore(f.knowledge.context());
    const filler = sampleClaim();
    filler.statement += 'x'.repeat(65535 - Buffer.byteLength(JSON.stringify(filler)));
    await claims.write(filler);
    await f.formation.start();
    for (const seq of [1, 2]) f.formation.capture('chat', { route, entry: { seq, type: 'user', text: 'x'.repeat(105000) } });
    const job = await f.formation.recap('chat');
    if (!job) throw new Error('Expected recap');
    await waitJob(f.formation.worker.queue, job.id);
    expect(calls).toBe(2);
    const generated = (await claims.list()).filter((claim) => claim.name === draft.name);
    expect(generated.map((claim) => claim.statement)).toEqual(['Use only the verified corrected boundary.']);
  } finally { await f.close(); }
});

it('splits short multi-message output and preserves earlier drafts when the next part hits its input limit', async () => {
  const draft = newDraft();
  const corrected = 'Retry once after confirming the operation is idempotent.';
  const f = await formationFixture((_route, _system, input) => {
    const { transcript, local_claims: local } = JSON.parse(input) as { transcript: { content: string }[]; local_claims: Claim[] };
    if (transcript.length > 1) throw new JobError('structured_output_limit', 'Combined response truncated');
    const text = transcript[0]?.content ?? '';
    if (text.startsWith('a')) return Promise.resolve({ text: JSON.stringify({ ...emptyOutput(), new_claims: [draft] }) });
    if (text.length > 300 && local.length) throw new JobError('context_limit', 'Split while keeping draft');
    expect(local[0]?.name).toBe(draft.name);
    return Promise.resolve({ text: JSON.stringify({ ...emptyOutput(), updated_claims: [{ ...draft, id: local[0]?.id, status: 'active', statement: corrected }] }) });
  });
  try {
    await f.formation.start();
    for (const [seq, letter] of ['a', 'b'].entries()) {
      f.formation.capture('short', { route, entry: { seq, type: 'user', text: letter.repeat(480) } });
    }
    const job = await f.formation.recap('short');
    if (!job) throw new Error('Expected recap');
    await waitJob(f.formation.worker.queue, job.id);
    expect((await new ClaimStore(f.knowledge.context()).list()).map((claim) => claim.statement)).toEqual([corrected]);
  } finally { await f.close(); }
});
