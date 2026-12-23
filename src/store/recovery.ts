// 在知识锁内先写脏标记，提交实体、引用和游标后再清除。首次打开兼容无标记的历史记录。
import { join } from 'node:path';
import fs from 'node:fs/promises';
import { z } from 'zod';
import type { StoreContext } from './context.js';
import { hasCode } from './errors.js';
import { writeYamlAtomic } from './yaml.js';
import { removeFile } from './atomic.js';

type Kind = 'formation' | 'inbox' | 'dream';
const checked = { dream: new WeakSet<StoreContext>(), inbox: new WeakSet<StoreContext>(), formation: new WeakSet<StoreContext>() };
const marker = (ctx: StoreContext, kind: Kind) => join(ctx.paths.root, 'runtime', kind + '_pending.yaml');

export async function recoveryRequired(ctx: StoreContext, kind: Kind): Promise<boolean> {
  if (!checked[kind].has(ctx)) return true;
  try { await fs.access(marker(ctx, kind)); return true; }
  catch (error) { if (hasCode(error, 'ENOENT')) return false; throw error; }
}
export function beginRecovery(ctx: StoreContext, kind: Kind): Promise<void> {
  checked[kind].delete(ctx);
  return writeYamlAtomic(marker(ctx, kind), true, z.literal(true), ctx.logger);
}
export async function endRecovery(ctx: StoreContext, kind: Kind): Promise<void> {
  await removeFile(marker(ctx, kind), ctx.logger);
  checked[kind].add(ctx);
}
export function checkedEmpty(ctx: StoreContext, kind: Kind): void { checked[kind].add(ctx); }
