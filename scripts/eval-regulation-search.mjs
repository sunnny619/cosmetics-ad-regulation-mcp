// Measures search_regulations on evals/dev/regulation-search/queries.json through a running MCP endpoint.
// Usage:
//   read -rs MCP_API_KEY; export MCP_API_KEY
//   MCP_URL=https://<worker>/mcp node scripts/eval-regulation-search.mjs [--set dev|holdout] [--top-k 5] [--json]
// Prints hit@1/3/5, MRR, the search mode and the vector-score spread of expected vs other hits,
// which is what VECTOR_MIN_SCORE in src/regulation/search.ts should be calibrated against.
// Works against `npm run dev` (keyword only) and a deployed Worker (semantic + keyword).
import { readFileSync } from 'node:fs';

const url = process.env.MCP_URL;
const key = process.env.MCP_API_KEY;
if (!url || !key) {
  console.error('MCP_URL과 MCP_API_KEY 환경 변수를 설정하세요.');
  process.exit(2);
}
const topKFlag = process.argv.indexOf('--top-k');
const topK = topKFlag > 0 ? Number(process.argv[topKFlag + 1]) : 5;
const asJson = process.argv.includes('--json');
const setFlag = process.argv.indexOf('--set');
const set = setFlag > 0 ? process.argv[setFlag + 1] : 'dev';
if (!['dev', 'holdout'].includes(set)) { console.error('--set은 dev 또는 holdout'); process.exit(2); }
const golden = JSON.parse(readFileSync(new URL(`../evals/${set}/regulation-search/queries.json`, import.meta.url), 'utf8'));

async function rpc(id, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  const data = text.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
  return JSON.parse(data.length > 0 ? data.at(-1) : text);
}

await rpc(0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'regulation-eval', version: '1.0.0' } });

const rows = [];
for (const [i, item] of golden.queries.entries()) {
  const message = await rpc(i + 1, 'tools/call', { name: 'search_regulations', arguments: { query: item.query, top_k: Math.min(topK, 8) } });
  const outcome = message.result?.structuredContent;
  if (!outcome) throw new Error(`${item.id}: ${JSON.stringify(message.error ?? message.result)}`);
  const units = outcome.results.map((result) => result.unit);
  const rank = units.findIndex((unit) => item.expected_units.includes(unit)) + 1;
  rows.push({
    id: item.id, query: item.query, mode: outcome.mode, rank,
    expected_scores: outcome.results.filter((r) => item.expected_units.includes(r.unit)).map((r) => r.vector_score).filter((s) => s !== null),
    other_scores: outcome.results.filter((r) => !item.expected_units.includes(r.unit)).map((r) => r.vector_score).filter((s) => s !== null),
    top: units.slice(0, 3),
  });
}

const n = rows.length;
const hit = (k) => rows.filter((row) => row.rank > 0 && row.rank <= k).length / n;
const mrr = rows.reduce((sum, row) => sum + (row.rank > 0 ? 1 / row.rank : 0), 0) / n;
const spread = (values) => values.length === 0 ? null : {
  min: Math.min(...values), max: Math.max(...values), mean: Math.round(values.reduce((a, b) => a + b, 0) / values.length * 1000) / 1000,
};
const summary = {
  set, queries: n, top_k: topK, modes: [...new Set(rows.map((row) => row.mode))],
  hit_at_1: hit(1), hit_at_3: hit(3), hit_at_5: hit(5), mrr: Math.round(mrr * 1000) / 1000,
  expected_vector_scores: spread(rows.flatMap((row) => row.expected_scores)),
  other_vector_scores: spread(rows.flatMap((row) => row.other_scores)),
};

if (asJson) {
  console.log(JSON.stringify({ summary, rows }, null, 2));
} else {
  for (const row of rows) console.log(`${row.rank > 0 ? `#${row.rank}` : 'miss'}\t${row.id}\t${row.query}\t→ ${row.top.join(' | ')}`);
  console.log(JSON.stringify(summary, null, 2));
}
