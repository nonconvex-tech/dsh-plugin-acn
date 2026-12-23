// 对本段可见的本地知识做词项排序。明确引用与前段的修改优先，不从检索结果授予额外编辑权限。
import type { Claim } from '../protocol/claim.js';
import type { PreparedFormation } from './prepare.js';

function terms(text: string): string[] {
  const keys: string[] = [];
  for (const [token] of text.normalize('NFKC').toLowerCase().matchAll(/[\p{Script=Han}]+|[a-z0-9]+(?:[._/-][a-z0-9]+)*/gu)) {
    if (/^\p{Script=Han}/u.test(token)) {
      const chars = Array.from(token);
      for (let i = 1; i < chars.length; i++) keys.push(chars.slice(i - 1, i + 1).join(''));
    } else {
      keys.push(token);
      if (/[._/-]/.test(token)) keys.push(...token.split(/[._/-]/).filter((key) => key.length > 1));
    }
  }
  return keys;
}
export function rankedClaims(claims: Claim[], text: string, references: ReadonlySet<string>, changed: ReadonlyMap<string, Claim>): Claim[] {
  const query = new Set(terms(text));
  const df = new Map<string, number>();
  const docs = claims.map((claim) => {
    const title = claim.name + ' ' + claim.scope;
    const words = terms([title, title, claim.statement, claim.evidence_summary].join(' '));
    const freq = new Map<string, number>();
    for (const word of words) if (query.has(word)) freq.set(word, (freq.get(word) ?? 0) + 1);
    for (const word of freq.keys()) df.set(word, (df.get(word) ?? 0) + 1);
    return { claim, freq, length: words.length };
  });
  const average = docs.reduce((n, doc) => n + doc.length, 0) / docs.length || 1;
  return docs.map(({ claim, freq, length }) => {
    let rank = 0;
    for (const [word, count] of freq) {
      const idf = Math.log((docs.length + 1) / ((df.get(word) ?? 0) + 0.5));
      rank += idf * count * 2.2 / (count + 1.2 * (0.25 + 0.75 * length / average));
    }
    return { claim, rank };
  }).sort((a, b) => Number(changed.has(b.claim.id)) - Number(changed.has(a.claim.id)) ||
    Number(references.has(b.claim.id)) - Number(references.has(a.claim.id)) || b.rank - a.rank).map((item) => item.claim);
}

// 只复用完全相同的有效知识。对新建之间有引用的记录，先保留完整关系交给后续整理。
export function reuseDuplicates(plan: PreparedFormation, existing: ReadonlyMap<string, Claim>): void {
  const key = (c: Claim) => JSON.stringify([c.holder, c.scope, c.name, c.statement, c.confidence, c.evidence_summary, [...c.source_claim_ids].sort()]);
  const updated = new Set(plan.claims.map((claim) => claim.id));
  const eligible = [...existing.values()].filter((c) => c.status === 'active' && !updated.has(c.id));
  const seen = new Map(eligible.map((c) => [key(c), c]));
  const references = new Set<string>([...plan.claims.flatMap((c) => c.source_claim_ids), ...plan.disputes.flatMap((d) => d.claims)]);
  plan.claims = plan.claims.filter((c) => {
    if (existing.has(c.id) || c.status !== 'active') return true;
    const prior = seen.get(key(c));
    if (!prior || references.has(c.id)) { seen.set(key(c), c); return true; }
    if (existing.has(prior.id) && !plan.usedClaimIds.includes(prior.id)) plan.usedClaimIds.push(prior.id);
    return false;
  });
}
