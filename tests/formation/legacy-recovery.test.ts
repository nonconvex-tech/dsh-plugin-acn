import fs from 'node:fs/promises';
import { expect, it } from 'vitest';
import { JobQueue } from '../../src/worker/queue.js';
import { TranscriptStore } from '../../src/formation/transcript.js';
import { emptyOutput, formationFixture, waitJob } from './helpers.js';

it('skips a malformed main-file row only inside the confirmed interval and resumes the later range', async () => {
  const inputs: string[] = [];
  const f = await formationFixture((_route, _system, input) => {
    inputs.push(input);
    return Promise.resolve({ text: JSON.stringify(emptyOutput()) });
  });
  const ctx = f.knowledge.context();
  const q = new JobQueue(ctx);
  const id = 'chat';
  const retained = { seq: 500, type: 'user' as const, text: 'future evidence' };
  const broken = { seq: 240, type: 'user', text: null };
  const file = ctx.paths.transcript(id);
  const rows = (...entries: unknown[]) => entries.map((entry) => JSON.stringify(entry) + '\n').join('');
  try {
    await f.formation.transcript.record(id, { route: { provider: 'example', model: 'example' }, entry: retained });
    const first = await q.enqueue('recap', { untilSeq: 240 }, id);
    await q.settle(first, 'failed');
    const failed = await q.read(first.id);
    if (!failed) throw new Error('Missing first job');
    const later = await q.enqueue('recap', { untilSeq: 500 }, id);
    await fs.writeFile(file, rows(broken, { ...retained, text: null }));
    await expect(q.controlFormation(first.id, 'skip_recap', failed.updatedAt)).rejects.toMatchObject({ kind: 'transcript' });
    expect((await f.formation.transcript.state(id)).recappedThroughSeq).toBe(-1);
    expect(await fs.readFile(file, 'utf8')).toBe(rows(broken, { ...retained, text: null }));
    await fs.writeFile(file, rows(broken, retained));
    await expect(f.formation.transcript.read(id)).rejects.toMatchObject({ kind: 'transcript' });
    // 重新启动队列，恢复已经确认的跳过意图；后续任务只能读取保留下来的 500。
    await f.formation.start();
    await waitJob(q, later.id);
    expect((await q.read(first.id))?.state).toBe('skipped');
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain('future evidence');
    expect((await new TranscriptStore(ctx).state(id)).recappedThroughSeq).toBe(500);
  } finally { await f.close(); }
});

it('recovers a queued pre-upgrade retry without bypassing an earlier boundary', async () => {
  const f = await formationFixture(() => Promise.resolve({ text: JSON.stringify(emptyOutput()) }));
  const ctx = f.knowledge.context();
  const q = new JobQueue(ctx);
  try {
    const earlier = await q.enqueue('recap', { untilSeq: 100 }, 'chat');
    await q.settle(earlier, 'failed');
    const first = await q.enqueue('recap', { untilSeq: 240, trigger: 'manual' }, 'chat');
    await q.settle(first, 'failed');
    const duplicate = await q.enqueue('recap', { untilSeq: 240, trigger: 'idle' }, 'chat');
    await q.settle(duplicate, 'failed');
    const later = await q.enqueue('recap', { untilSeq: 500 }, 'chat');
    // 旧 retry() 在磁盘上保留初始 payload，重置 attempts 并刷新 updatedAt。
    await fs.writeFile(ctx.paths.job(first.id), JSON.stringify({ ...first, state: 'queued', attempts: 0, updatedAt: first.createdAt + 100 }));
    const reopened = new JobQueue(ctx);
    const kinds = new Set(['recap'] as const);
    expect(await reopened.claim(kinds)).toBeNull();
    await new TranscriptStore(ctx).advance('chat', 'recap', 100);
    const claimed = await reopened.claim(kinds);
    expect(claimed?.id).toBe(first.id);
    if (!claimed) throw new Error('Expected legacy retry to run');
    const all = await reopened.list();
    expect(await reopened.formationBlocked(claimed, all)).toBe(false);
    expect(await reopened.formationBlocked(later, all)).toBe(true);
    expect((await reopened.read(duplicate.id))?.state).toBe('failed');
  } finally { await f.close(); }
});
