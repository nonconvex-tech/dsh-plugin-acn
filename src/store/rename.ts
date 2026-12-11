// Windows 扫描程序可能短暂占用文件；仅重试原子 rename，不删除或复制目标。
import fs from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { hasCode } from './errors.js';

// 共享冲突可持续超过半秒。错开队列读者的轮询周期，总退避最多 1.43 秒。
const maxRetries = 12;
const maxDelayMs = 160;

export async function renameFile(source: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try { await fs.rename(source, destination); return; }
    catch (error) {
      if (process.platform !== 'win32' || attempt >= maxRetries || !['EPERM', 'EACCES', 'EBUSY'].some((code) => hasCode(error, code))) throw error;
      const delay = Math.min(10 * 2 ** attempt, maxDelayMs);
      await setTimeout(Math.ceil(delay * (0.5 + Math.random() / 2)));
    }
  }
}
