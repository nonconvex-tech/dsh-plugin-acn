// 审计正文保留整理前后、复核和真实执行结果；审计写失败时不能开始 Claim 提交。
import { join } from 'node:path';
import type { StoreContext } from '../store/context.js';
import { writeTextAtomic } from '../store/atomic.js';
import type { Checkpoint, Progress } from './schema.js';

export async function executionAudit(context: StoreContext, jobId: string, checkpoint: Checkpoint): Promise<void> {
  const id = checkpoint.operation?.validation_id ?? 'final';
  const heading = checkpoint.applied ? '已应用' : 'prepared（尚未确认完成）';
  const note = `# Dream ${heading}\n\n这份记录核对结构、来源和版本，不保证语义正确。\n\n组：${checkpoint.operation?.group_id ?? 'final'}。\n\n${checkpoint.groups.map((group) => `- completed=${group.completed} skipped=${group.skipped}：${group.before.map((claim) => claim.id).join(', ')}`).join('\n')}\n\n实际变更：${Object.keys(checkpoint.self_versions).join(', ') || '无'}\n\n\`\`\`json\n${JSON.stringify(checkpoint, null, 2)}\n\`\`\`\n`;
  await writeTextAtomic(join(context.paths.dreamJob(jobId), 'executions', `${id}.md`), note, context.logger);
}
export async function jobReport(context: StoreContext, jobId: string, progress: Progress, coverage: unknown, records: readonly Checkpoint[]): Promise<void> {
  const budget = progress.autonomy;
  const reviewed = new Set(progress.entries.filter((entry) => entry.status === 'kept' || entry.status === 'executed').flatMap((entry) => entry.candidate.claim_ids));
  const retired = new Set(records.flatMap((record) => record.groups.filter((group) => group.completed && !group.skipped).flatMap((group) => group.after.filter((claim) => claim.status === 'deprecated').map((claim) => claim.id))));
  const counts = budget?.initial_count === undefined ? '' : [
    '起始有效知识 ' + budget.initial_count, '已读取 ' + budget.read_ids.length, '已审阅 ' + reviewed.size,
    '已废弃 ' + retired.size, '上下文精简 ' + budget.epoch + ' 次',
    budget.shrink ? '超额整理目标 120 条，保留独立知识' : '常规整理',
  ].join(' · ');
  const note = `# Dream ${progress.finished ? '本次已结束' : progress.autonomy?.wrap_up !== undefined ? '额度收尾中' : '处理中'}\n\n模型轮数：${progress.autonomy === undefined ? '旧阶段模式' : `${progress.autonomy.steps}/${progress.autonomy.limit}；收尾 ${progress.autonomy.wrap_up?.steps ?? 0}/${progress.autonomy.wrap_up?.limit ?? progress.autonomy.closing_limit ?? 0}`}\n\n${counts}\n\n质量清理：${progress.discovery.review.quality}\n\n证据校准：${progress.discovery.review.evidence}\n\n主题整合：${progress.discovery.review.consolidation}\n\n覆盖：\`${JSON.stringify(coverage)}\`\n\n${progress.entries.map((entry) => `- ${entry.candidate.group_id}：${entry.status}；${entry.reason || entry.candidate.reason}`).join('\n') || '本轮没有需要修改的候选。'}\n\n实际修改 ID：${[...new Set(records.flatMap((record) => Object.keys(record.self_versions)))].join(', ') || '无'}\n\n未探索不代表不存在；保持原样是合法结果。已提交组的保留信息与最终名称经过模型语义复核，硬校验不证明语义正确。\n`;
  await writeTextAtomic(join(context.paths.dreamJob(jobId), 'report.md'), note, context.logger);
}
