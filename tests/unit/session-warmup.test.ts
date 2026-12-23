// 空闲预热不替下一轮做准入决定，实际前台等待过的任务仍执行整轮隔离。
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Foreground } from '../../src/knowledge/foreground.js';
import { KnowledgeSessions } from '../../src/knowledge/sessions.js';
import { AcnKnowledge } from '../../src/knowledge/service.js';
import { resolveConfig } from '../../src/config.js';
import { acquireFileLease } from '../../src/store/lock.js';
import { ClaimStore } from '../../src/store/claims.js';
import { sampleClaim } from '../knowledge-fixtures.js';
import { logger } from '../helpers.js';

it.each([true, false])('limits a failed warmup to callers sharing its turn (joined=$0)', async (joined) => {
  const foreground = new Foreground(logger);
  try {
    const warm = foreground.run('a', 'resume', undefined, () => Promise.reject(new Error('Busy.')), 'warmup');
    const prompt = joined ? foreground.run('a', 'prompt', undefined, () => Promise.resolve()) : undefined;
    expect(await warm).toBe(false);
    if (prompt) expect(await prompt).toBe(false);
    expect(await foreground.run('a', 'step', undefined, () => Promise.resolve())).toBe(!joined);
    foreground.reset('a');
    expect(await foreground.run('a', 'prompt', undefined, () => Promise.resolve())).toBe(true);
  } finally { foreground.close(); }
});

it('restores an existing frozen catalog under the session write lock', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'acn-resume-'));
  const knowledge = new AcnKnowledge(resolveConfig({ agentId: 'agent-a', home: root }), logger);
  try {
    await knowledge.initialize();
    const item = sampleClaim();
    await new ClaimStore(knowledge.context()).write(item);
    const original = new KnowledgeSessions(knowledge);
    await original.freeze('a', 'startup');
    const path = knowledge.context().paths.sessionState('a');
    const before = await fs.readFile(path);
    const lease = await acquireFileLease(path + '.lock');
    try {
      for (const source of ['resume', 'compact'] as const) {
        const resumed = new KnowledgeSessions(knowledge);
        await resumed.freeze('a', source, undefined, false, AbortSignal.timeout(800));
        expect(resumed.catalog('a')).toContain(item.name);
      }
      expect(await fs.readFile(path)).toEqual(before);
    } finally { await lease.release(); }
  } finally {
    await knowledge.jobs?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
