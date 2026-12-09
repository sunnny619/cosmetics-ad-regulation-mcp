import type { ProductInfo } from '../shared/contracts/types';
import { CORPUS_VERSION, REGULATION_CHUNKS } from './corpus.generated';
import { CASE_NUMBERING_NOTE, normalizeQuery, searchRegulations, type SearchBindings, type SearchOutcome } from './search';
import { prefetchQueryEmbeddings } from './semantic';
import type { RegulationChunk, RegulationKind } from './types';

// One input/output contract for search_regulations (one claim) and search_regulations_batch (1–10 claims):
// both run the same hybrid search per claim and answer { product, corpus_version, claims[] }.

export const MAX_CLAIMS = 10;
export const DEFAULT_TOP_K = 3;
export const MAX_TOP_K = 5;
export const TEXT_LIMIT = 5_500;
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
 * in one Workers AI call up front; the per-claim searches then reuse them. One claim failing does not stop the others.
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
  if (bindings.ai) {
    try {
      await prefetchQueryEmbeddings(bindings.ai, input.claim_texts.map(normalizeQuery));
    } catch {
      // Keep claim text out of logs. Do not retry per claim: answer every claim from keywords.
      console.error('REGULATION_QUERY_EMBEDDING_FAILED');
      semantic = {};
      semanticNote = '의미 검색 중 오류가 났습니다.';
    }
  }

  const claims: ClaimOutcome[] = [];
  for (const claimText of input.claim_texts) {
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
  return { product: input.product, corpus_version: CORPUS_VERSION, claims };
}

function render(outcome: RegulationSearchOutcome): string {
  const { product } = outcome;
  // Notes shared by several claims are printed once at the end and referred to by number.
  const notes: string[] = [];
  const ref = (note: string) => {
    let index = notes.indexOf(note);
    if (index < 0) index = notes.push(note) - 1;
    return `※${index + 1}`;
  };
  // A provision (e.g. the 제37조 penalty) is printed in full the first time and referred back to afterwards.
  const shownBasis = new Map<string, string>();
  const lines = [
    `제품: ${product.name} · ${product.type} · ${product.functional_types.join(', ')} · 자료 판본 ${outcome.corpus_version}`,
    '결과는 광고 문구와 관련된 규정 원문 발췌와 위반 시 적용될 수 있는 조문입니다. 위반 여부는 광고 맥락으로 판단하세요. 원문 전체는 get_regulation(chunk_id).',
  ];
  outcome.claims.forEach((claim, i) => {
    const status = claim.status === 'ok' ? `결과 ${claim.results.length}건` : claim.status === 'no_results' ? '결과 없음' : '검색 실패';
    const mode = claim.mode === 'hybrid' ? ' · 의미+키워드' : claim.mode === 'keyword_only' ? ' · 키워드만' : '';
    lines.push('', `[주장 ${i + 1}] ${claim.claim_text} — ${status}${mode}${claim.limitations.length > 0 ? ` (${claim.limitations.map(ref).join(' ')})` : ''}`);
    for (const error of claim.errors) lines.push(`오류 ${error.code}: ${error.message}`);
    claim.results.forEach((result, j) => {
      const label = `${i + 1}-${j + 1}`;
      const period = result.effective_from ? ` · ${result.effective_from}~${result.effective_to ?? ''}` : '';
      lines.push(`${label}) ${result.chunk_id} · ${result.source_title} ${result.section}${period}`);
      const basisLines = result.legal_basis.map((basis) => {
        const first = shownBasis.get(basis);
        if (!first) shownBasis.set(basis, label);
        return `근거: ${first ? `${first}과 같음` : basis}`;
      });
      lines.push(...new Set(basisLines));
      lines.push(result.text);
    });
  });
  if (notes.length > 0) lines.push('', ...notes.map((note, i) => `※${i + 1} ${note}`));
  return lines.join('\n');
}

/**
 * Text for the model, at most maxChars. When it is too long, the lowest-ranked result of the claim with the most
 * results (the later claim on a tie) is dropped until it fits; structured output is trimmed the same way so both agree.
 */
export function formatClaims(outcome: RegulationSearchOutcome, maxChars = TEXT_LIMIT): { text: string; outcome: RegulationSearchOutcome } {
  const trimmed: RegulationSearchOutcome = {
    ...outcome, claims: outcome.claims.map((claim) => ({ ...claim, results: [...claim.results], limitations: [...claim.limitations] })),
  };
  const dropped = new Array<number>(trimmed.claims.length).fill(0);
  const withNotes = () => ({
    ...trimmed,
    claims: trimmed.claims.map((claim, i) => dropped[i] === 0 ? claim : {
      ...claim, limitations: [...claim.limitations, `출력 길이 제한으로 하위 결과 ${dropped[i]}건을 뺐습니다. top_k를 줄이거나 주장을 나눠 검색하세요.`],
    }),
  });
  let text = render(withNotes());
  while (text.length > maxChars) {
    let target = -1;
    trimmed.claims.forEach((claim, i) => {
      if (claim.results.length > 0 && (target < 0 || claim.results.length >= trimmed.claims[target].results.length)) target = i;
    });
    if (target < 0) break;
    trimmed.claims[target].results.pop();
    dropped[target] += 1;
    text = render(withNotes());
  }
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1)}…`;
  return { text, outcome: withNotes() };
}
