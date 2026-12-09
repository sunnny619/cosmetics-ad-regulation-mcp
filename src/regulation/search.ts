import { CORPUS_VERSION, REGULATION_CHUNKS, REGULATION_UNITS } from './corpus.generated';
import { buildKeywordIndex, type KeywordIndex } from './keyword';
import { semanticScores, type EmbeddingAi } from './semantic';
import { REGULATION_KIND_LABELS, type RegulationChunk, type RegulationKind } from './types';

/** Cosine similarity below this is treated as "not related". Calibrate with `npm run eval`. */
export const VECTOR_MIN_SCORE = 0.4;
const RRF_K = 60;
const VECTOR_CANDIDATES = 20;
const KEYWORD_CANDIDATES = 20;
export const DEFAULT_TOP_K = 5;
export const MAX_TOP_K = 8;

export interface SearchBindings {
  ai?: EmbeddingAi;
}

export interface SearchOptions {
  kinds?: readonly RegulationKind[];
  topK?: number;
}

export interface SearchHit {
  id: string;
  unit_id: string;
  unit: string;
  kind: RegulationKind;
  kind_label: string;
  title: string;
  edition: string;
  part: number;
  parts: number;
  source_url: string | null;
  notes: string[];
  /** Provisions and sanctions that may apply if the expression is used. Reference, not a verdict. */
  legal_basis: string[];
  text: string;
  matched_by: ('vector' | 'keyword')[];
  vector_score: number | null;
  score: number;
}

export interface SearchOutcome {
  status: 'ok' | 'no_results';
  mode: 'hybrid' | 'keyword_only';
  corpus_version: string;
  results: SearchHit[];
  limitations: string[];
}

const byId = new Map(REGULATION_CHUNKS.map((chunk) => [chunk.id, chunk]));
let keywordIndex: KeywordIndex | undefined;
function keywords(): KeywordIndex {
  keywordIndex ??= buildKeywordIndex(REGULATION_CHUNKS);
  return keywordIndex;
}

export const CASE_NUMBERING_NOTE = '처분 사례의 조문은 처분 당시 번호입니다. 2026. 11. 26. 별표 5 개정 전 사목·바목·아목은 현행 아목·사목·자목, 당시 법 제13조제1항제4호는 현행 제5호입니다.';

/** One spelling per query, shared by search and the query-embedding cache. */
export function normalizeQuery(query: string): string {
  return query.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function hit(chunk: RegulationChunk, matchedBy: SearchHit['matched_by'], vectorScore: number | null, score: number): SearchHit {
  return {
    id: chunk.id, unit_id: chunk.unitId, unit: chunk.unit, kind: chunk.kind, kind_label: REGULATION_KIND_LABELS[chunk.kind],
    title: chunk.title, edition: chunk.edition, part: chunk.part, parts: chunk.parts, source_url: chunk.sourceUrl,
    notes: chunk.notes, legal_basis: chunk.legalBasis, text: chunk.text, matched_by: matchedBy,
    vector_score: vectorScore === null ? null : round(vectorScore, 3), score: round(score, 4),
  };
}

export async function searchRegulations(query: string, options: SearchOptions, bindings: SearchBindings): Promise<SearchOutcome> {
  const topK = Math.min(Math.max(options.topK ?? DEFAULT_TOP_K, 1), MAX_TOP_K);
  const kinds = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : undefined;
  const allowed = (chunk: RegulationChunk) => !kinds || kinds.has(chunk.kind);
  const normalized = normalizeQuery(query);
  const limitations: string[] = [];

  const keywordRanked = keywords().search(normalized, allowed).slice(0, KEYWORD_CANDIDATES);

  let mode: SearchOutcome['mode'] = 'keyword_only';
  const vectorScores = new Map<string, number>();
  const vectorRanked: RegulationChunk[] = [];
  if (!bindings.ai) {
    limitations.push('의미 검색 연결(Workers AI)이 없어 키워드 검색만 했습니다.');
  } else {
    try {
      for (const { chunk, score } of await semanticScores(bindings.ai, normalized)) {
        if (!allowed(chunk)) continue;
        vectorScores.set(chunk.id, score);
        if (score >= VECTOR_MIN_SCORE && vectorRanked.length < VECTOR_CANDIDATES) vectorRanked.push(chunk);
      }
      mode = 'hybrid';
    } catch {
      // Keep query text out of logs; the caller sees the degraded mode in the result.
      console.error('REGULATION_SEMANTIC_SEARCH_FAILED');
      limitations.push('의미 검색 중 오류가 나서 키워드 검색 결과만 돌려줍니다.');
    }
  }

  // Reciprocal rank fusion: a chunk ranked high by either retriever surfaces; one found by both ranks first.
  const fused = new Map<string, { chunk: RegulationChunk; score: number; by: Set<'vector' | 'keyword'> }>();
  const add = (chunk: RegulationChunk, rank: number, source: 'vector' | 'keyword') => {
    const entry = fused.get(chunk.id) ?? { chunk, score: 0, by: new Set() };
    entry.score += 1 / (RRF_K + rank + 1);
    entry.by.add(source);
    fused.set(chunk.id, entry);
  };
  vectorRanked.forEach((chunk, rank) => add(chunk, rank, 'vector'));
  keywordRanked.forEach((item, rank) => add(item.chunk, rank, 'keyword'));

  const results = [...fused.values()]
    .sort((a, b) => b.score - a.score
      || (vectorScores.get(b.chunk.id) ?? 0) - (vectorScores.get(a.chunk.id) ?? 0)
      || a.chunk.id.localeCompare(b.chunk.id))
    .slice(0, topK)
    .map((entry) => hit(
      entry.chunk,
      (['vector', 'keyword'] as const).filter((by) => entry.by.has(by)),
      vectorScores.get(entry.chunk.id) ?? null,
      entry.score,
    ));

  if (results.some((result) => result.kind === 'case')) limitations.push(CASE_NUMBERING_NOTE);
  return { status: results.length > 0 ? 'ok' : 'no_results', mode, corpus_version: CORPUS_VERSION, results, limitations };
}

export interface RegulationDocument {
  unit_id: string;
  unit: string;
  kind: RegulationKind;
  kind_label: string;
  title: string;
  parts: { id: string; header: string; text: string }[];
  legal_basis: string[];
  source_url: string | null;
  corpus_version: string;
}

/** Full clause by unit id (r012) or chunk id (r012-p2); a chunk id returns its whole clause. */
export function getRegulation(id: string): RegulationDocument | undefined {
  const unitId = id.replace(/-p\d+$/, '');
  const unit = REGULATION_UNITS.find((candidate) => candidate.unitId === unitId);
  if (!unit) return undefined;
  const chunks = unit.chunkIds.map((chunkId) => byId.get(chunkId)!);
  return {
    unit_id: unit.unitId, unit: unit.unit, kind: unit.kind, kind_label: REGULATION_KIND_LABELS[unit.kind], title: unit.title,
    parts: chunks.map((chunk) => ({ id: chunk.id, header: chunk.header, text: chunk.text })),
    legal_basis: chunks[0]?.legalBasis ?? [],
    source_url: chunks[0]?.sourceUrl ?? null, corpus_version: CORPUS_VERSION,
  };
}

/** Plain-text rendering for the model, bounded so builder tool results stay short. */
export function formatSearch(outcome: SearchOutcome, maxChars = 5_000): string {
  const lines = [`검색 방식: ${outcome.mode === 'hybrid' ? '의미+키워드' : '키워드만'} · 결과 ${outcome.results.length}건 · 자료 판본 ${outcome.corpus_version}`];
  if (outcome.status === 'no_results') lines.push('관련 조항을 찾지 못했습니다. 검색어를 규정 용어로 바꿔 다시 검색하거나 "근거 확인 필요"로 표시하세요.');
  let used = lines[0].length;
  let omitted = 0;
  // The same provision (e.g. the 제37조 penalty) recurs across results; print it once and refer back.
  const shownBasis = new Map<string, number>();
  outcome.results.forEach((result, index) => {
    const basis = result.legal_basis.map((line) => {
      const first = shownBasis.get(line);
      return `위반 시 적용될 수 있는 조문: ${first === undefined ? line : `[${first}]과 같음`}`;
    });
    const block = [
      `\n[${index + 1}] ${result.id} · ${result.kind_label} · ${result.title}${result.parts > 1 ? ` (부분 ${result.part}/${result.parts})` : ''}`,
      `기준: ${result.edition}${result.source_url ? ` · ${result.source_url}` : ''}`,
      ...result.notes.map((note) => `참고: ${note}`),
      ...[...new Set(basis)],
      result.text,
    ].join('\n');
    if (used + block.length > maxChars) { omitted += 1; return; }
    used += block.length;
    lines.push(block);
    for (const line of result.legal_basis) if (!shownBasis.has(line)) shownBasis.set(line, index + 1);
  });
  if (shownBasis.size > 0) lines.push('\n조문은 위반 시 적용될 수 있는 참고 근거입니다. 실제 위반 여부와 처분은 광고 전체 맥락으로 판단합니다.');
  if (omitted > 0) lines.push(`\n길이 제한으로 ${omitted}건을 뺐습니다. top_k를 줄이거나 get_regulation으로 원문을 보세요.`);
  for (const limitation of outcome.limitations) lines.push(`\n주의: ${limitation}`);
  return lines.join('\n');
}
