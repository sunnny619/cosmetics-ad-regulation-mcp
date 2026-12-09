#!/usr/bin/env node
// Scores the regulation MCP on an ad-case eval set (evals/cases/*.json, format in evals/cases/README.md).
// Each case is sent as one search_regulations_batch call with its product and claim_texts, the way the agent calls it.
//
// Usage: MCP_URL=https://…/mcp MCP_API_KEY=… node scripts/eval-cases.mjs [--set evals/cases/eval-set-v1.json] [--split dev|holdout] [--label name] [--json out.json]
//   --split takes the case ids from evals/cases/splits.json.
//
// Metrics, over claims whose expected_units is not empty:
//   hit@k         an expected unit is in the top k
//   mrr           1 / rank of the first expected unit (0 if not in the top 5)
//   relevant_hit@k  an expected or also-relevant unit is in the top k (lenient: the label's broader set)
//   relevant@3    share of the top 3 that is an expected or also-relevant unit
//   articles@k    every expected_articles entry appears in the legal_basis of the top k (claims that have articles)
// broken down by verdict (부적합 first), source (상세페이지 / 인스타그램 / 시험 보고서) and the expected unit's group.
import { readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const setPath = arg('--set', 'evals/cases/eval-set-v1.json');
const label = arg('--label', 'run');
const jsonOut = arg('--json');
const url = process.env.MCP_URL;
const key = process.env.MCP_API_KEY;
if (!url || !key) throw new Error('MCP_URL and MCP_API_KEY are required');

const set = JSON.parse(readFileSync(setPath, 'utf8'));
const split = arg('--split');
if (split) {
  const ids = JSON.parse(readFileSync(new URL('../evals/cases/splits.json', import.meta.url), 'utf8'))[split];
  if (!Array.isArray(ids)) throw new Error(`unknown split ${split}`);
  set.cases = set.cases.filter((item) => ids.includes(item.case_id));
}
const corpusSource = readFileSync(new URL('../src/regulation/corpus.generated.ts', import.meta.url), 'utf8');
const localVersion = corpusSource.match(/CORPUS_VERSION = "([0-9a-f]+)"/)[1];
const chunks = JSON.parse(corpusSource.split('REGULATION_CHUNKS: readonly RegulationChunk[] = ')[1].trim().replace(/;$/, ''));
const unitOf = new Map(chunks.map((chunk) => [chunk.id, chunk.unit]));
const squash = (text) => text.replace(/\s/g, '');

async function call(name, args_) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args_ } }),
  });
  const text = await response.text();
  const data = text.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5));
  const message = JSON.parse(data.at(-1) ?? text);
  if (!message.result || message.result.isError) throw new Error(`${name} failed: HTTP ${response.status}`);
  return message.result.structuredContent;
}

const sourceOf = (source) => (source.includes('인스타그램') ? '인스타그램' : source.includes('보고서') ? '시험 보고서' : '상세페이지');
const groupOf = (unit) => {
  if (unit.startsWith('지침_별표1_의약품오인')) return '지침 별표1 의약품 오인';
  if (unit.startsWith('지침_별표1')) return '지침 별표1 기타 금지 표현';
  if (unit.startsWith('지침_별표2') || unit.startsWith('실증')) return '실증 대상·실증 규정';
  if (unit.startsWith('시행규칙')) return '시행규칙 별표5';
  return '기타(법·지침 주의사항)';
};

const rows = [];
const latencies = [];
const modes = {};
let version;
for (const item of set.cases) {
  const started = Date.now();
  const outcome = await call('search_regulations_batch', { product: item.product, claim_texts: item.claims.map((claim) => claim.claim_text), top_k: 5, include_details: true });
  latencies.push(Date.now() - started);
  version = outcome.corpus_version;
  outcome.claims.forEach((result, i) => {
    const claim = item.claims[i];
    modes[result.mode] = (modes[result.mode] ?? 0) + 1;
    const units = result.results.map((hit) => unitOf.get(hit.chunk_id));
    const rank = units.findIndex((unit) => claim.expected_units.includes(unit)) + 1;
    const relevant = new Set([...claim.expected_units, ...(claim.also_relevant_units ?? [])]);
    const basisAt = (k) => squash(result.results.slice(0, k).flatMap((hit) => hit.legal_basis).join(' '));
    const articles = claim.expected_articles ?? [];
    rows.push({
      case_id: item.case_id, source: sourceOf(item.source ?? ''), claim_text: claim.claim_text, verdict: claim.verdict,
      expected_units: claim.expected_units, group: claim.expected_units.length > 0 ? groupOf(claim.expected_units[0]) : null,
      rank, relevant_rank: units.findIndex((unit) => relevant.has(unit)) + 1, top_units: units,
      relevant_at_3: units.slice(0, 3).filter((unit) => relevant.has(unit)).length / Math.max(Math.min(units.length, 3), 1),
      articles_at_3: articles.length > 0 ? articles.every((a) => basisAt(3).includes(squash(a))) : null,
      articles_at_5: articles.length > 0 ? articles.every((a) => basisAt(5).includes(squash(a))) : null,
    });
  });
}
if (version !== localVersion) throw new Error(`deployed corpus ${version} differs from local ${localVersion}`);

const round = (x) => Math.round(x * 1000) / 1000;
function metrics(subset) {
  const scored = subset.filter((row) => row.expected_units.length > 0);
  const n = scored.length;
  if (n === 0) return { n: 0 };
  const hit = (k) => round(scored.filter((row) => row.rank > 0 && row.rank <= k).length / n);
  const withArticles = scored.filter((row) => row.articles_at_3 !== null);
  return {
    n, hit_at_1: hit(1), hit_at_3: hit(3), hit_at_5: hit(5),
    mrr: round(scored.reduce((sum, row) => sum + (row.rank > 0 ? 1 / row.rank : 0), 0) / n),
    relevant_hit_at_1: round(scored.filter((row) => row.relevant_rank === 1).length / n),
    relevant_hit_at_3: round(scored.filter((row) => row.relevant_rank > 0 && row.relevant_rank <= 3).length / n),
    relevant_at_3: round(scored.reduce((sum, row) => sum + row.relevant_at_3, 0) / n),
    articles_n: withArticles.length,
    articles_at_3: withArticles.length ? round(withArticles.filter((row) => row.articles_at_3).length / withArticles.length) : null,
    articles_at_5: withArticles.length ? round(withArticles.filter((row) => row.articles_at_5).length / withArticles.length) : null,
  };
}
const by = (key) => Object.fromEntries([...new Set(rows.map((row) => row[key]).filter(Boolean))].sort()
  .map((value) => [value, metrics(rows.filter((row) => row[key] === value))]));

const sorted = [...latencies].sort((a, b) => a - b);
const report = {
  label, set: setPath, split: split ?? 'all', corpus_version: version, cases: set.cases.length, claims: rows.length,
  claims_scored: rows.filter((row) => row.expected_units.length > 0).length, modes,
  overall: metrics(rows),
  by_verdict: by('verdict'), by_source: by('source'), by_group: by('group'),
  latency_ms: { per_case_median: sorted[Math.floor(sorted.length / 2)], per_case_max: sorted.at(-1) },
  misses: rows.filter((row) => row.expected_units.length > 0 && (row.rank === 0 || row.rank > 3))
    .map(({ case_id, claim_text, verdict, expected_units, rank, top_units }) => ({ case_id, claim_text, verdict, expected: expected_units[0], rank, top3: top_units.slice(0, 3) })),
  rows,
};
if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`);
const { rows: _rows, ...summary } = report;
console.log(JSON.stringify(summary, null, 2));
