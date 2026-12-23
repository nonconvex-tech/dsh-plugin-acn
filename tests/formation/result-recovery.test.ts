// 处理器执行和队列状态写入有不同的重试边界。测试只中断写回，保留真实的文件和锁。
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { JobError } from '../../src/worker/types.js';
import { DurableWorker } from '../../src/worker/worker.js';
import { context } from '../helpers.js';
import { waitJob } from './helpers.js';

it.each([true, false])('retries only the final status write after a file error (handler failed=$0)', async (failed) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'acn-result-'));
  const worker = new DurableWorker(context(root), { pollMs: 25 });
  const rename = fs.rename.bind(fs);
  let calls = 0;
  let interrupted = false;
  try {
    const job = await worker.enqueue('dream', { manual: true });
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!interrupted && calls > 0 && to === worker.context.paths.job(job.id)) {
        interrupted = true;
        throw Object.assign(new Error('Temporary status write failure.'), { code: 'EIO' });
      }
      await rename(from, to);
    });
    worker.register('dream', () => {
      calls++;
      if (failed) throw new JobError('model', 'Missing review.');
      return Promise.resolve({ committed: true });
    });
    await worker.start();
    const result = await waitJob(worker.queue, job.id, failed ? 'failed' : 'succeeded');
    expect(interrupted).toBe(true);
    expect(calls).toBe(1);
    expect(result.attempts).toBe(1);
    expect(result).toMatchObject(failed ? { lastErrorKind: 'model', lastError: 'Missing review.' } : { result: { committed: true } });
  } finally {
    vi.restoreAllMocks();
    await worker.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('recovers an interrupted claim without replaying an unrelated pending result', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'acn-result-'));
  const worker = new DurableWorker(context(root), { pollMs: 25 });
  const calls: string[] = [];
  let blocked = true;
  let interrupted = false;
  try {
    const first = await worker.enqueue('recap', { untilSeq: 12 }, 'first');
    const second = await worker.enqueue('recap', { untilSeq: 12 }, 'second');
    const claim = worker.queue.claim.bind(worker.queue);
    const settle = worker.queue.settle.bind(worker.queue);
    vi.spyOn(worker.queue, 'claim').mockImplementation(async (...args) => {
      const job = await claim(...args);
      if (!interrupted && job?.id === second.id) {
        interrupted = true;
        throw new Error('Queue release interrupted.');
      }
      return job;
    });
    vi.spyOn(worker.queue, 'settle').mockImplementation(async (...args) => {
      if (blocked && args[0].id === first.id) throw new Error('Result file busy.');
      await settle(...args);
    });
    worker.register('recap', (job) => { calls.push(job.id); return Promise.resolve({ done: true }); });
    await worker.start();
    await waitJob(worker.queue, second.id);
    expect(interrupted).toBe(true);
    const next = await worker.enqueue('recap', { untilSeq: 24 }, 'first');
    const other = await worker.enqueue('recap', { untilSeq: 24 }, 'third');
    await waitJob(worker.queue, other.id);
    expect((await worker.queue.read(next.id))?.state).toBe('queued');
    blocked = false;
    await waitJob(worker.queue, first.id);
    await waitJob(worker.queue, next.id);
    expect(calls).toEqual([first.id, second.id, other.id, next.id]);
  } finally {
    blocked = false;
    await worker.close();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps a confirmed cancellation when a status write is retried', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'acn-result-'));
  const worker = new DurableWorker(context(root));
  try {
    await worker.enqueue('recap', { untilSeq: 7 }, 'first');
    const job = await worker.queue.claim(new Set(['recap']));
    if (!job) throw new Error('Expected a running recap.');
    await worker.queue.controlFormation(job.id, 'cancel_recap', job.updatedAt);
    await worker.queue.settle(job, 'succeeded');
    expect((await worker.queue.read(job.id))?.state).toBe('cancelled');
  } finally { await worker.close(); await fs.rm(root, { recursive: true, force: true }); }
});
