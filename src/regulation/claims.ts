import type { ProductInfo } from '../shared/contracts/types';
import { CORPUS_VERSION, REGULATION_CHUNKS } from './corpus.generated';
import { CASE_NUMBERING_NOTE, normalizeQuery, searchRegulations, type SearchBindings, type SearchOutcome } from './search';
import { tokenize } from './keyword';
import { EMBEDDING_BATCH, prefetchQueryEmbeddings } from './semantic';
import type { RegulationChunk, RegulationKind, RegulationRef } from './types';

// One input/output contract for search_regulations (one claim) and search_regulations_batch (any number of claims):
// both run the same hybrid search per claim and answer { product, corpus_version, claims[] }. Every claim is answered;
// the text is kept compact (see render) and structured output carries details only when asked.

export const DEFAULT_TOP_K = 3;
export const MAX_TOP_K = 5;
const EXCERPT_CHARS = 400;

export interface ClaimResult {
  chunk_id: string;
  kind: RegulationKind;
  text: string;
  source_title: string;
  section: string;
  source_url: string | null;
  effective_from: string | null;
  effective_to: string | null;
  /** Provisions and sanctions that may apply if the claim matches this clause. Reference, not a verdict. */
  legal_basis: string[];
  matched_by: ('vector' | 'keyword')[];
  vector_score: number | null;
}

export interface ClaimOutcome {
  claim_text: string;
  status: 'ok' | 'no_results' | 'error';
  /** hybrid = semantic + keyword; keyword_only = semantic search unavailable; null when the search failed. */
  mode: 'hybrid' | 'keyword_only' | null;
  results: ClaimResult[];
  limitations: string[];
  errors: { code: string; message: string }[];
}

export interface RegulationSearchOutcome {
  product: ProductInfo;
  corpus_version: string;
  claims: ClaimOutcome[];
}

export interface RegulationSearchInput {
  product: ProductInfo;
  claim_texts: string[];
  kinds?: RegulationKind[];
  top_k?: number;
}

type Search = typeof searchRegulations;

const byId = new Map(REGULATION_CHUNKS.map((chunk) => [chunk.id, chunk]));

export const NOTE_KEYWORD_ONLY = '키워드 검색만 사용';
export const NOTE_REVISION_DATE = '지침의 effective_from은 시행일이 아닌 개정일 기준입니다.';
export const NOTE_ACT_DATE = '시행규칙 별표의 effective_from은 같은 총리령(제2176호)의 시행일 기준입니다. 별표별 시행일은 부칙에서 확인이 필요합니다.';
export const NOTE_CASE = '처분 사례는 규정이 아닙니다. 조문은 처분 당시 번호입니다(옛 사목·바목·아목 = 현행 아목·사목·자목, 옛 법 제13조제1항제4호 = 현행 제5호).';
export const NOTE_UNKNOWN_DATE = '적용 시점 미확인';

function excerpt(text: string): string {
  return text.length <= EXCERPT_CHARS ? text : `${text.slice(0, EXCERPT_CHARS - 1)}…`;
}

/** Notes on when each returned clause applies, in a fixed order and without repeats. */
function dateNotes(chunks: RegulationChunk[], today: string): string[] {
  const notes: string[] = [];
  const add = (note: string) => { if (!notes.includes(note)) notes.push(note); };
  for (const chunk of chunks) {
    if (chunk.dateBasis === 'case') add(NOTE_CASE);
    if (chunk.dateBasis === 'revision') add(NOTE_REVISION_DATE);
    if (chunk.dateBasis === 'act_effective') add(NOTE_ACT_DATE);
    if (chunk.dateBasis === 'unknown') add(`${NOTE_UNKNOWN_DATE}: ${chunk.id}`);
    if (chunk.effectiveFrom && chunk.dateBasis !== 'revision' && chunk.effectiveFrom > today) {
      add(`${chunk.sourceTitle}은(는) 아직 시행 전입니다(시행 ${chunk.effectiveFrom}). 현재 적용되는 직전 판본과 다를 수 있습니다.`);
    }
  }
  return notes;
}

function claimFrom(claimText: string, outcome: SearchOutcome, semanticNote: string | undefined, today: string): ClaimOutcome {
  const results = outcome.results.map((hit) => {
    const chunk = byId.get(hit.id)!;
    return {
      chunk,
      result: {
        chunk_id: chunk.id, kind: chunk.kind, text: excerpt(chunk.text), source_title: chunk.sourceTitle, section: chunk.section,
        source_url: chunk.sourceUrl, effective_from: chunk.effectiveFrom, effective_to: chunk.effectiveTo,
        legal_basis: chunk.legalBasis, matched_by: hit.matched_by, vector_score: hit.vector_score,
      } satisfies ClaimResult,
    };
  });
  const limitations: string[] = [];
  if (outcome.mode === 'keyword_only') {
    limitations.push(`${NOTE_KEYWORD_ONLY}: ${semanticNote ?? outcome.limitations[0] ?? '의미 검색을 쓰지 못했습니다.'}`);
  }
  // Search-level notes other than the keyword-only reason and the case note (replaced by NOTE_CASE).
  for (const note of outcome.limitations) {
    if (note !== CASE_NUMBERING_NOTE && !(outcome.mode === 'keyword_only' && note === outcome.limitations[0])) limitations.push(note);
  }
  limitations.push(...dateNotes(results.map((item) => item.chunk), today));
  return {
    claim_text: claimText, status: outcome.status, mode: outcome.mode,
    results: results.map((item) => item.result), limitations, errors: [],
  };
}

/**
 * Searches every claim with searchRegulations (bge-m3 semantic + BM25 keyword, RRF). Query embeddings are computed
 * up front in Workers AI calls of up to EMBEDDING_BATCH claims; the per-claim searches then reuse them. One claim failing does not stop the others.
 * Product is echoed for the agent's judgment and does not affect ranking.
 */
export async function searchClaims(
  input: RegulationSearchInput, bindings: SearchBindings, options: { search?: Search; today?: string } = {},
): Promise<RegulationSearchOutcome> {
  const search = options.search ?? searchRegulations;
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const topK = Math.min(Math.max(input.top_k ?? DEFAULT_TOP_K, 1), MAX_TOP_K);

  let semantic: SearchBindings = bindings;
  let semanticNote: string | undefined;
  const claims: ClaimOutcome[] = [];
  // Claims go in windows of EMBEDDING_BATCH: one Workers AI call embeds a window, then its claims are searched while
  // those embeddings are still in the query cache. Any number of claims stays within the model's batch size.
  for (let start = 0; start < input.claim_texts.length; start += EMBEDDING_BATCH) {
    const window = input.claim_texts.slice(start, start + EMBEDDING_BATCH);
    if (semantic.ai) {
      try {
        await prefetchQueryEmbeddings(semantic.ai, window.map(normalizeQuery));
      } catch {
        // Keep claim text out of logs. Do not retry per claim: answer the remaining claims from keywords.
        console.error('REGULATION_QUERY_EMBEDDING_FAILED');
        semantic = {};
        semanticNote = '의미 검색 중 오류가 났습니다.';
      }
    }
    for (const claimText of window) {
      try {
        const outcome = await search(claimText, { topK, kinds: input.kinds }, semantic);
        claims.push(claimFrom(claimText, outcome, semanticNote, today));
      } catch {
        console.error('REGULATION_CLAIM_SEARCH_FAILED');
        claims.push({
          claim_text: claimText, status: 'error', mode: null, results: [], limitations: [],
          errors: [{ code: 'SEARCH_FAILED', message: '이 주장의 규정 검색이 실패했습니다. 다시 시도하세요.' }],
        });
      }
    }
  }
  return { product: input.product, corpus_version: CORPUS_VERSION, claims };
}

// ---------------------------------------------------------------------------------------------------------------
// Text for the model. Agent builders cut long tool results (Be My Agent keeps about 6,000 characters by default and
// 20,000 with a harness), so the text is compact and every claim is always present:
// - each result shows only the parts of its clause that share words with the claim (plus that line's heading),
//   and a clause already shown for an earlier claim is referred back to instead of repeated;
// - provisions and sanctions (legal_basis) are listed once at the end and cited by letter;
// - if the text is still over TEXT_LIMIT, excerpts shrink and then disappear before anything else is dropped.
// ---------------------------------------------------------------------------------------------------------------

export const TEXT_LIMIT = 18_000;

/**
 * Text limit from MCP_TEXT_LIMIT, for agents whose builder keeps fewer characters (e.g. 5800 without a harness).
 * Anything that is not a whole number from 1,000 to 1,000,000 falls back to TEXT_LIMIT.
 */
export function textLimitFrom(value: string | undefined): number {
  const n = Number(value?.trim());
  return value?.trim() && Number.isInteger(n) && n >= 1_000 && n <= 1_000_000 ? n : TEXT_LIMIT;
}
/** Tried in order until the text fits: shorter excerpts, then none, then one line per repeated clause, then top result only. */
const LEVELS = [
  { excerpt: 220, shortRepeats: false, maxResults: Infinity },
  { excerpt: 120, shortRepeats: false, maxResults: Infinity },
  { excerpt: 0, shortRepeats: false, maxResults: Infinity },
  { excerpt: 0, shortRepeats: true, maxResults: Infinity },
  { excerpt: 0, shortRepeats: true, maxResults: 1 },
] as const;
type Level = (typeof LEVELS)[number];
const KIND_SHORT: Record<RegulationKind, string> = {
  law: '화장품법', enforcement_rule: '시행규칙', substantiation_rule: '실증규정', guideline: '관리지침', case: '처분사례',
};

interface Item { line: number; index: number; prefix: string; text: string; tokens: Set<string> }

/** Splits a clause into its lines and "· " list items; a line's text before its first item is that line's heading. */
function items(chunk: RegulationChunk): Item[] {
  const out: Item[] = [];
  chunk.text.split('\n').forEach((raw, line) => {
    const text = raw.trim();
    if (!text || (chunk.kind === 'case' && text.startsWith('형식:'))) return;
    const parts = text.split(/\s*(?=·\s)/).map((part) => part.trim()).filter(Boolean);
    const prefix = parts.length > 1 && !parts[0].startsWith('·') ? parts.shift()! : '';
    parts.forEach((part, index) => out.push({ line, index, prefix, text: part, tokens: new Set(tokenize(part)) }));
  });
  return out;
}

// Rare words weigh more than words found in most clauses ("제품", "표현", "피부"), so excerpts follow the claim's
// distinctive words. Document frequency is counted once over the bundled corpus.
let idfCache: Map<string, number> | undefined;
function idf(token: string): number {
  if (!idfCache) {
    const df = new Map<string, number>();
    for (const chunk of REGULATION_CHUNKS) for (const t of new Set(tokenize(chunk.text))) df.set(t, (df.get(t) ?? 0) + 1);
    idfCache = new Map([...df].map(([t, n]) => [t, Math.log(REGULATION_CHUNKS.length / n)]));
  }
  return idfCache.get(token) ?? Math.log(REGULATION_CHUNKS.length);
}

/** Sum of the rarity of the claim's words found in the item. */
function overlap(item: Item, query: Set<string>): number {
  let score = 0;
  for (const token of query) if (item.tokens.has(token)) score += idf(token);
  return score;
}

/** An item counts as related to the claim from this score (about two uncommon words). */
const RELATED_SCORE = 3;

/**
 * Items most related to the claim, in clause order, within budget characters. Case tables give one row.
 * A clause with no related item gets no excerpt: its opening lines would only add unrelated text.
 */
function pickItems(candidates: Item[], query: Set<string>, budget: number, kind: RegulationKind): Item[] {
  const ranked = candidates.map((item) => ({ item, score: overlap(item, query) }))
    .filter((entry) => entry.score >= RELATED_SCORE)
    .sort((a, b) => b.score - a.score || a.item.line - b.item.line || a.item.index - b.item.index);
  const chosen: Item[] = [];
  let used = 0;
  for (const { item } of ranked) {
    if (chosen.length > 0 && (kind === 'case' || used + item.text.length > budget)) break;
    chosen.push(item);
    used += item.text.length;
  }
  return chosen.sort((a, b) => a.line - b.line || a.index - b.index);
}

function joinItems(chosen: Item[], budget: number): string {
  const lines = new Map<number, Item[]>();
  for (const item of chosen) lines.set(item.line, [...(lines.get(item.line) ?? []), item]);
  const text = [...lines.values()].map((group) => [group[0].prefix, ...group.map((item) => item.text)].filter(Boolean).join(' ')).join(' / ');
  return text.length <= budget ? text : `${text.slice(0, budget - 1)}…`;
}

/**
 * Pointers ("참조:" lines) to related clauses, e.g. 기능성 오인 → 의약품 오인 for 기미. Shown whenever the claim contains
 * one of a ref's terms, even if the related clause is already a result: the note states the condition (e.g. the 별표 2
 * exception needs 심사(보고)) that the two excerpts leave to be pieced together. One line per set of terms: a ref to a
 * clause the search left out wins; otherwise the line names the result that already shows the clause.
 */
function refLines(claim: ClaimOutcome, claimNumber: number, level: Level): string[] {
  const results = claim.results.slice(0, level.maxResults);
  const position = new Map<string, number>();
  results.forEach((result, j) => {
    const unitId = byId.get(result.chunk_id)?.unitId;
    if (unitId && !position.has(unitId)) position.set(unitId, j + 1);
  });
  const text = claim.claim_text.normalize('NFKC');
  const chosen = new Map<string, RegulationRef>();
  for (const result of results) {
    for (const ref of byId.get(result.chunk_id)?.refs ?? []) {
      if (!ref.terms.some((term) => text.includes(term))) continue;
      const key = [...ref.terms].sort().join('·');
      const current = chosen.get(key);
      if (!current || (position.has(current.unitId) && !position.has(ref.unitId))) chosen.set(key, ref);
    }
  }
  return [...chosen.values()].map((ref) => {
    const target = byId.get(`${ref.unitId}-p1`);
    const where = target ? ` ${KIND_SHORT[target.kind]} · ${target.section}` : '';
    const shown = position.get(ref.unitId);
    return `  참조 → ${ref.unitId}${shown ? ` (결과 ${claimNumber}-${shown})` : where}: ${ref.note}`;
  });
}

function render(outcome: RegulationSearchOutcome, level: Level): string {
  const budget = level.excerpt;
  const { product } = outcome;
  const notes: string[] = [];
  const ref = (note: string) => {
    let index = notes.indexOf(note);
    if (index < 0) index = notes.push(note) - 1;
    return `※${index + 1}`;
  };
  const basisLetters = new Map<string, string>();
  const letter = (basis: string) => {
    let code = basisLetters.get(basis);
    if (!code) {
      const n = basisLetters.size;
      code = n < 26 ? String.fromCharCode(65 + n) : `Z${n - 25}`;
      basisLetters.set(basis, code);
    }
    return code;
  };
  const kindsUsed = new Set<RegulationChunk['kind']>();
  const shown = new Map<string, { label: string; items: Set<string> }>();

  const modes = new Set(outcome.claims.map((claim) => claim.mode).filter(Boolean));
  const modeLabel = (mode: ClaimOutcome['mode']) => (mode === 'hybrid' ? '의미+키워드' : mode === 'keyword_only' ? '키워드만' : '');
  const head = [
    `제품: ${product.name || '미확인'} · ${product.type || '미확인'} · ${product.functional_types.join(', ') || '미확인'} · 판본 ${outcome.corpus_version}`
      + (modes.size === 1 ? ` · 검색 ${modeLabel([...modes][0] as ClaimOutcome['mode'])}` : ''),
    '규정 발췌와 근거 조문입니다(위반 판정 아님). 발췌는 문구와 관련된 부분만이며 원문 전체는 get_regulation(id).',
  ];
  const lines: string[] = [];

  outcome.claims.forEach((claim, i) => {
    const status = claim.status === 'ok' ? `${claim.results.length}건` : claim.status === 'no_results' ? '결과 없음' : '검색 실패';
    const mode = modes.size > 1 && claim.mode ? ` · ${modeLabel(claim.mode)}` : '';
    const noteRefs = claim.limitations.length > 0 ? ` (${claim.limitations.map(ref).join(' ')})` : '';
    lines.push(`[${i + 1}] ${claim.claim_text} — ${status}${mode}${noteRefs}`);
    for (const error of claim.errors) lines.push(`  오류 ${error.code}: ${error.message}`);
    const query = new Set(tokenize(claim.claim_text));
    claim.results.slice(0, level.maxResults).forEach((result, j) => {
      const label = `${i + 1}-${j + 1}`;
      const chunk = byId.get(result.chunk_id);
      kindsUsed.add(result.kind);
      const basis = result.legal_basis.length > 0 ? ` · 근거 ${[...new Set(result.legal_basis.map(letter))].join('')}` : '';
      const seen = shown.get(result.chunk_id);
      if (seen && level.shortRepeats) {
        lines.push(`${label} ${result.chunk_id} (${seen.label}과 같은 조항)`);
        return;
      }
      lines.push(`${label} ${result.chunk_id} ${KIND_SHORT[result.kind]} · ${result.section}${basis}`);
      if (!seen && (!chunk || budget === 0)) shown.set(result.chunk_id, { label, items: new Set() });
      if (!chunk || budget === 0) return;
      const all = items(chunk);
      if (!seen) {
        const chosen = pickItems(all, query, budget, chunk.kind);
        shown.set(chunk.id, { label, items: new Set(chosen.map((item) => `${item.line}.${item.index}`)) });
        if (chosen.length > 0) lines.push(`  ${joinItems(chosen, budget)}`);
        return;
      }
      const shownBefore = seen.items.size > 0;
      const fresh = pickItems(all.filter((item) => !seen.items.has(`${item.line}.${item.index}`)), query, budget, chunk.kind);
      for (const item of fresh) seen.items.add(`${item.line}.${item.index}`);
      if (fresh.length > 0) lines.push(`  ${shownBefore ? '(추가) ' : ''}${joinItems(fresh, budget)}`);
      else if (shownBefore) lines.push(`  발췌는 ${seen.label} 참고`);
    });
    lines.push(...refLines(claim, i + 1, level));
  });

  // Provisions, notes and any shortening notice come before the claims: if a client still cuts the text, only the
  // last claims are lost (and can be searched again), while every letter and ※ already printed keeps its meaning.
  if (basisLetters.size > 0) {
    head.push('근거 조문(위반 시 적용될 수 있는 조문·처분, 판정 아님):');
    for (const [basis, code] of basisLetters) head.push(`${code} ${basis}`);
  }
  if (notes.length > 0) head.push(...notes.map((note, i) => `※${i + 1} ${note}`));
  const titles = new Map(REGULATION_CHUNKS.map((chunk) => [chunk.kind, chunk.sourceTitle]));
  if (kindsUsed.size > 0) head.push(`자료: ${[...kindsUsed].map((kind) => `${KIND_SHORT[kind]}=${titles.get(kind)}`).join(', ')}`);
  if (level !== LEVELS[0]) {
    const cut = [
      budget === 0 ? '발췌를 뺐습니다' : '발췌를 줄였습니다',
      level.shortRepeats ? '반복 조항은 번호만 적었습니다' : '',
      Number.isFinite(level.maxResults) ? `주장마다 ${level.maxResults}위 결과만 남겼습니다` : '',
    ].filter(Boolean).join(', ');
    head.push(`출력 길이 제한으로 ${cut}. 필요한 조항은 get_regulation(id)으로 확인하거나 주장을 나눠 다시 검색하세요.`);
  }
  return [...head, '', ...lines].join('\n');
}

export interface CompactClaim {
  claim_text: string;
  status: ClaimOutcome['status'];
  mode: ClaimOutcome['mode'];
  results: { chunk_id: string; kind: RegulationKind }[];
  errors: ClaimOutcome['errors'];
}

export interface CompactOutcome {
  product: ProductInfo;
  corpus_version: string;
  claims: CompactClaim[];
}

/**
 * Text for the model, never cut by claim: it steps down through LEVELS until it fits TEXT_LIMIT.
 * Structured output is compact by default (ids, status, mode); details=true returns every field as searched,
 * for evaluation scripts and tests.
 */
export function formatClaims(
  outcome: RegulationSearchOutcome, options: { details?: boolean; limit?: number } = {},
): { text: string; structured: RegulationSearchOutcome | CompactOutcome } {
  const limit = options.limit ?? TEXT_LIMIT;
  let text = '';
  for (const level of LEVELS) {
    text = render(outcome, level);
    if (text.length <= limit) break;
  }
  if (options.details) return { text, structured: outcome };
  return {
    text,
    structured: {
      product: outcome.product, corpus_version: outcome.corpus_version,
      claims: outcome.claims.map((claim) => ({
        claim_text: claim.claim_text, status: claim.status, mode: claim.mode,
        results: claim.results.map((result) => ({ chunk_id: result.chunk_id, kind: result.kind })), errors: claim.errors,
      })),
    },
  };
}
