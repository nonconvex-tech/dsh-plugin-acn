// 目录只含有界身份字段，按更新时间排序并在严格字符预算内保留遗漏计数。
import type { Claim } from '../protocol/claim.js';
import type { ScopesOverviewSnapshot } from '../protocol/router.js';
import { boundedText, sortClaims } from './pages.js';

export function renderCatalog(claims: readonly Claim[], budget: { maxClaims: number; maxChars: number }): string {
  const active = sortClaims(claims.filter((claim) => claim.status !== 'deprecated'));
  const rows = active.slice(0, budget.maxClaims).map((claim) =>
    `${claim.id} | ${JSON.stringify(boundedText(claim.name, 120).text)} | ${JSON.stringify(boundedText(claim.scope, 240).text)} | ${claim.confidence} | ${claim.status}`);
  return fitRows(rows, active.length, budget.maxChars);
}

function fitRows(rows: string[], count: number, maxChars: number): string {
  const lines: string[] = [];
  for (const line of rows) {
    const omitted = count - lines.length - 1;
    const candidate = [...lines, line, ...(omitted > 0 ? [`另有 ${omitted} 条，用 claim 工具搜索。`] : [])].join('\n');
    if (Array.from(candidate).length > maxChars) break;
    lines.push(line);
  }
  const omitted = count - lines.length;
  if (omitted > 0) lines.push(`另有 ${omitted} 条，用 claim 工具搜索。`);
  if (count === 0) lines.push('暂无 active/stale Claim。');
  return boundedText(lines.join('\n'), maxChars).text;
}

export function formatScopeOverview(overview: ScopesOverviewSnapshot, maxChars: number): string {
  const rows = overview.scopes.map((item) => `${JSON.stringify(item.scope)} | active=${item.active_claims} | stale=${item.stale_claims} | open_disputes=${item.open_disputes} | resolved_disputes=${item.resolved_disputes}`);
  return boundedText(`\n\nTeam scope overview (discovery only):\n${rows.join('\n') || '(empty)'}`, maxChars).text;
}

export function catalogWithOverview(text: string, count: number, overview: string, maxChars: number): string {
  // 旧快照把团队概览直接附在本地目录后。只使用冻结的 Claim 行，保留原始排序和省略计数。
  const local = text.split('\n\n', 1)[0] ?? '';
  const reserved = Math.min(Math.floor(maxChars / 2), Array.from(overview).length);
  const rows = local.split('\n').filter((line) => line.includes(' | '));
  const prefix = fitRows(rows, count, Math.max(1, maxChars - reserved));
  return prefix + boundedText(overview, maxChars - Array.from(prefix).length).text;
}
