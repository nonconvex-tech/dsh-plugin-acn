// 存储错误只携带分类和位置，不把待写入的业务正文放进错误信息。
export class StoreError extends Error {
  constructor(readonly kind: 'io' | 'decode' | 'encode' | 'conflict' | 'ownership' | 'lock_timeout' | 'lock_order' | 'lock_compromised', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StoreError';
  }
}
export class LockTimeoutError extends StoreError {
  constructor(path: string) { super('lock_timeout', `Timed out acquiring lock: ${path}`); this.name = 'LockTimeoutError'; }
}
export function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

export function storageFailure(error: unknown): { kind: string; message: string } {
  let current = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    if (current instanceof StoreError && current.kind.startsWith('lock_')) return { kind: 'storage_lock', message: '知识库锁繁忙或已失效，请稍后重试。' };
    if (hasCode(current, 'ENOSPC') || hasCode(current, 'EDQUOT')) return { kind: 'storage_space', message: '本地可用空间或配额不足，请释放空间后重试。' };
    if (hasCode(current, 'EBUSY') || hasCode(current, 'ETXTBSY') || hasCode(current, 'EAGAIN')) return { kind: 'storage_busy', message: '本地文件正被占用，请稍后重试。' };
    if (hasCode(current, 'EACCES') || hasCode(current, 'EPERM') || hasCode(current, 'EROFS')) return { kind: 'storage_permission', message: '无法访问本地文件，请检查目录权限、只读设置及文件占用。' };
    if (current instanceof StoreError && ['decode', 'conflict', 'ownership'].includes(current.kind)) return { kind: 'storage_data', message: '本地记录无法解析或版本不一致，请保留数据并检查诊断日志。' };
    if (current instanceof SyntaxError || current.name === 'ZodError') return { kind: 'storage_data', message: '记录格式无效，请保留数据并检查诊断日志。' };
    if (hasCode(current, 'ENOENT') || hasCode(current, 'EIO')) return { kind: 'storage_io', message: '本地文件缺失或读写异常，请检查知识目录是否可用。' };
    current = current.cause;
  }
  return error instanceof StoreError ? { kind: 'storage_io', message: '本地读写未完成，请检查知识目录和诊断日志。' }
    : { kind: 'task_unknown', message: '任务未完成，原因暂未确定。请查看诊断日志后重试。' };
}
