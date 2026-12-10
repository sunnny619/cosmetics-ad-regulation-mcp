import { env as baseEnv } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/index';
import { formatClaims, NOTE_CASE, NOTE_REVISION_DATE, searchClaims, TEXT_LIMIT, textLimitFrom, type RegulationSearchOutcome } from '../src/regulation/claims';
import { CORPUS_VERSION, REGULATION_CHUNKS, REGULATION_UNITS } from '../src/regulation/corpus.generated';
import { tokenize } from '../src/regulation/keyword';
import {
  CASE_NUMBERING_NOTE, getRegulation, normalizeQuery, searchRegulations, VECTOR_MIN_SCORE, type SearchOutcome,
} from '../src/regulation/search';
import {
  corpusEmbeddings, EMBEDDING_BATCH, EMBEDDING_MODEL, embeddingText, resetSemanticCache, semanticScores,
} from '../src/regulation/semantic';
import { REGULATION_KINDS } from '../src/regulation/types';
import { callTool, fakeAi, mcpKey, unit } from './helpers';

beforeEach(() => resetSemanticCache());

const PRODUCT = { name: '○○크림', type: 'skin_care', functional_types: ['non_functional'] } as const;
const claimsOf = (claim_texts: string[], extra: { kinds?: ('law' | 'enforcement_rule' | 'substantiation_rule' | 'guideline' | 'case')[]; top_k?: number } = {}) =>
  ({ product: { ...PRODUCT, functional_types: [...PRODUCT.functional_types] }, claim_texts, ...extra });

describe('regulation corpus', () => {
  it('bundles every clause file as stable, bounded chunks', () => {
    expect(REGULATION_UNITS).toHaveLength(49);
    expect(REGULATION_CHUNKS).toHaveLength(56);
    expect(new Set(REGULATION_CHUNKS.map((chunk) => chunk.id)).size).toBe(REGULATION_CHUNKS.length);
    expect(new Set(REGULATION_CHUNKS.map((chunk) => chunk.kind))).toEqual(new Set(REGULATION_KINDS));
    for (const chunk of REGULATION_CHUNKS) {
      expect(chunk.id).toMatch(/^r\d{3}-p\d+$/);
      expect(chunk.text.length).toBeGreaterThan(0);
      expect(chunk.header.length + chunk.text.length).toBeLessThanOrEqual(1_000);
      expect(chunk.title).not.toBe('');
    }
    expect(unit('화장품법_제14조_표시광고_실증').chunkIds).toHaveLength(2);
    expect(CORPUS_VERSION).toMatch(/^[0-9a-f]{16}$/);
  });

  it('tokenizes Hangul into bigrams so endings and particles still match', () => {
    expect(tokenize('피부 재생시켜요')).toEqual(['피부', '재생', '생시', '시켜', '켜요']);
    expect(tokenize('SPF50+ 120시간')).toEqual(['spf50', '120', '시간']);
    expect(tokenize('!!!')).toEqual([]);
  });
});

describe('semantic index', () => {
  it('embeds the corpus once per isolate in parallel batches and caches query vectors', async () => {
    const ai = fakeAi();
    await Promise.all([corpusEmbeddings(ai), corpusEmbeddings(ai)]);
    const batches = Math.ceil(REGULATION_CHUNKS.length / EMBEDDING_BATCH);
    expect(ai.calls).toHaveLength(batches);
    expect(ai.calls.every((call) => call.model === EMBEDDING_MODEL)).toBe(true);
    expect(ai.calls[0].texts[0]).toContain(REGULATION_CHUNKS[0].header);

    await semanticScores(ai, '보습');
    await semanticScores(ai, '보습');
    expect(ai.calls).toHaveLength(batches + 1);
  });

  it('scores every chunk by exact cosine similarity, best first', async () => {
    const [first, second] = [REGULATION_CHUNKS[10].id, REGULATION_CHUNKS[20].id];
    const scores = await semanticScores(fakeAi({ q: { [first]: 0.5, [second]: 0.7 } }), 'q');
    expect(scores).toHaveLength(REGULATION_CHUNKS.length);
    expect(scores[0].chunk.id).toBe(second);
    expect(scores[0].score).toBeCloseTo(0.7, 5);
    expect(scores[1].chunk.id).toBe(first);
    expect(scores[1].score).toBeCloseTo(0.5, 5);
  });

  it('embeds aliases with the chunk and indexes them for keywords, without showing them', async () => {
    const penalty = REGULATION_CHUNKS.find((chunk) => chunk.unit === '화장품법_제37조_벌칙')!;
    expect(penalty.aliases).toContain('형벌');
    expect(penalty.text).not.toContain('검색어:');
    expect(embeddingText(penalty)).toContain('형벌');
    const outcome = await searchRegulations('형벌', { kinds: ['law'] }, {});
    expect(outcome.results[0].unit).toBe('화장품법_제37조_벌칙');
    expect(formatClaims(await searchClaims(claimsOf(['형벌'], { kinds: ['law'] }), {})).text).not.toContain('검색어:');
  });

  it('retries the corpus embedding after a failure instead of caching it', async () => {
    await expect(corpusEmbeddings(fakeAi({}, { fail: true }))).rejects.toThrow();
    await expect(corpusEmbeddings(fakeAi())).resolves.toMatchObject({ version: CORPUS_VERSION });
  });

  it('refuses vectors of the wrong dimension', async () => {
    await expect(corpusEmbeddings(fakeAi({}, { dimensions: 2 }))).rejects.toThrow('EMBEDDING_SHAPE_MISMATCH');
  });
});

describe('searchRegulations', () => {
  it('falls back to keyword search and says so when Workers AI is not bound', async () => {
    const outcome = await searchRegulations('인체적용시험 보고서', {}, {});
    expect(outcome).toMatchObject({ status: 'ok', mode: 'keyword_only', corpus_version: CORPUS_VERSION });
    expect(outcome.results.length).toBeGreaterThan(0);
    expect(outcome.results.length).toBeLessThanOrEqual(5);
    expect(outcome.results[0].unit).toContain('인체적용시험');
    expect(outcome.results.every((result) => result.matched_by.join() === 'keyword' && result.vector_score === null)).toBe(true);
    expect(outcome.limitations[0]).toContain('키워드 검색만');
  });

  it('restricts results to the requested kinds and caps top_k at 8', async () => {
    const outcome = await searchRegulations('의약품 오인 광고', { kinds: ['case'], topK: 50 }, {});
    expect(outcome.results.length).toBeGreaterThan(0);
    expect(outcome.results.length).toBeLessThanOrEqual(8);
    expect(outcome.results.every((result) => result.kind === 'case')).toBe(true);
    expect(outcome.limitations).toContain(CASE_NUMBERING_NOTE);
  });

  it('distinguishes no results from a failed search', async () => {
    const outcome = await searchRegulations('zzqx', {}, {});
    expect(outcome).toMatchObject({ status: 'no_results', results: [] });
    expect(formatClaims(await searchClaims(claimsOf(['zzqx']), {})).text).toContain('결과 없음');
  });

  it('finds a paraphrase that shares no keywords and drops weak semantic matches', async () => {
    const semanticOnly = unit('지침_별표1_의약품오인_피부관련표현').chunkIds[0];
    const weak = unit('화장품법_제37조_벌칙').chunkIds[0];
    const query = '흉터 자국을 없애 줘요';
    const ai = fakeAi({ [query]: { [semanticOnly]: 0.81, [weak]: VECTOR_MIN_SCORE - 0.01 } });
    const outcome = await searchRegulations(query, { topK: 8 }, { ai });
    expect(outcome.mode).toBe('hybrid');
    const top = outcome.results.find((result) => result.id === semanticOnly)!;
    expect(top.matched_by).toContain('vector');
    expect(top.vector_score).toBe(0.81);
    expect(outcome.results.find((result) => result.id === weak)?.matched_by ?? []).not.toContain('vector');
  });

  it('ranks a chunk found by both retrievers above one found by either alone', async () => {
    const query = '인체적용시험 보고서';
    const keywordTop = (await searchRegulations(query, {}, {})).results[0].id;
    const other = unit('화장품법_제2조_정의_발췌').chunkIds[0];
    const outcome = await searchRegulations(query, {}, { ai: fakeAi({ [query]: { [other]: 0.9, [keywordTop]: 0.7 } }) });
    expect(outcome.results[0]).toMatchObject({ id: keywordTop, matched_by: ['vector', 'keyword'] });
  });

  it('applies the kinds filter to semantic results too', async () => {
    const guideline = unit('지침_별표1_의약품오인_피부관련표현').chunkIds[0];
    const query = '흉터 자국을 없애 줘요';
    const outcome = await searchRegulations(query, { kinds: ['law'] }, { ai: fakeAi({ [query]: { [guideline]: 0.9 } }) });
    expect(outcome.results.every((result) => result.kind === 'law')).toBe(true);
  });

  it('treats differently spaced queries as the same query', async () => {
    const ai = fakeAi();
    await searchRegulations('  인체적용시험   보고서 ', {}, { ai });
    const before = ai.calls.length;
    await searchRegulations('인체적용시험 보고서', {}, { ai });
    expect(ai.calls.length).toBe(before);
  });

  it('keeps answering from keywords when embedding fails', async () => {
    const outcome = await searchRegulations('인체적용시험 보고서', {}, { ai: fakeAi({}, { fail: true }) });
    expect(outcome).toMatchObject({ status: 'ok', mode: 'keyword_only' });
    expect(outcome.limitations.join()).toContain('오류');
  });
});

describe('legal basis', () => {
  it('attaches the provision, sanction and penalty to prohibition clauses and every part of them', () => {
    const skin = REGULATION_CHUNKS.find((chunk) => chunk.unit === '지침_별표1_의약품오인_피부관련표현')!;
    expect(skin.legalBasis.join('\n')).toContain('화장품법 제13조제1항제1호');
    expect(skin.legalBasis.join('\n')).toContain('별표 5 제2호가목');
    expect(skin.legalBasis.join('\n')).toContain('별표 7 제2호더목1)');
    expect(skin.legalBasis.join('\n')).toContain('제37조');
    expect(skin.text).not.toContain('근거:');
    for (const unitId of new Set(REGULATION_CHUNKS.map((chunk) => chunk.unitId))) {
      const parts = REGULATION_CHUNKS.filter((chunk) => chunk.unitId === unitId);
      expect(new Set(parts.map((chunk) => chunk.legalBasis.join('|'))).size).toBe(1);
    }
    const definition = REGULATION_CHUNKS.find((chunk) => chunk.unit === '화장품법_제2조_정의_발췌')!;
    expect(definition.legalBasis).toEqual([]);
  });

  it('keeps legal basis out of the embedded and keyword-indexed text', () => {
    const skin = REGULATION_CHUNKS.find((chunk) => chunk.unit === '지침_별표1_의약품오인_피부관련표현')!;
    expect(embeddingText(skin)).not.toContain('1년 이하의 징역');
  });

  it('lists each provision once at the end and cites it by letter', async () => {
    const { text, structured } = formatClaims(await searchClaims(claimsOf(['의약품 오인 피부 치료'], { kinds: ['guideline'], top_k: 5 }), {}), { details: true });
    expect(text).toContain('근거 조문(위반 시 적용될 수 있는 조문·처분, 판정 아님):');
    expect(text).toMatch(/\n[A-Z] 화장품법 제13조제1항제1호/);
    expect(text).toMatch(/· 근거 [A-Z]+/);
    expect(text.match(/1년 이하의 징역/g)).toHaveLength(1);
    expect((structured as RegulationSearchOutcome).claims[0].results[0].legal_basis.length).toBeGreaterThan(0);
  });

  it('excerpts the part of a clause that matches the claim and refers back to a clause already shown', async () => {
    const body = unit('지침_별표1_의약품오인_신체개선_원료_기타');
    const fixed = (ids: string[]) => async () => ({
      status: 'ok' as const, mode: 'keyword_only' as const, corpus_version: CORPUS_VERSION, limitations: [],
      results: ids.map((id) => ({ ...REGULATION_CHUNKS.find((chunk) => chunk.id === id)!, id, matched_by: ['keyword' as const], vector_score: null, score: 1 })),
    }) as unknown as SearchOutcome;
    const raw = await searchClaims(claimsOf(['얼굴 윤곽 V라인 완성', 'V라인 이중턱']), {}, { search: fixed([body.chunkIds[0]]) });
    const { text } = formatClaims(raw);
    expect(text).toContain('V라인');
    expect(text).toContain('연출한다');            // the exception on the same line comes with it
    expect(text).not.toContain('메디슨');           // unrelated items of the clause are left out
    expect(text).toContain('발췌는 1-1 참고');
  });

  it('prints provisions and notes before the claims, so a cut text keeps every letter it cites', async () => {
    const { text } = formatClaims(await searchClaims(claimsOf(['의약품 오인 피부 치료', '피부과 전문의 추천']), {}));
    const firstClaim = text.indexOf('\n[1] ');
    expect(text.indexOf('근거 조문(')).toBeGreaterThan(-1);
    expect(text.indexOf('근거 조문(')).toBeLessThan(firstClaim);
    expect(text.indexOf('※1 ')).toBeLessThan(firstClaim);
    expect(text.slice(firstClaim)).not.toMatch(/\n[A-Z] 화장품법/);
  });

  it('gives no excerpt for a clause that shares no distinctive word with the claim', async () => {
    const body = unit('지침_별표1_의약품오인_신체개선_원료_기타');
    const fixed = async () => ({
      status: 'ok' as const, mode: 'keyword_only' as const, corpus_version: CORPUS_VERSION, limitations: [],
      results: [{ ...REGULATION_CHUNKS.find((chunk) => chunk.id === body.chunkIds[0])!, id: body.chunkIds[0], matched_by: ['keyword' as const], vector_score: null, score: 1 }],
    }) as unknown as SearchOutcome;
    const { text } = formatClaims(await searchClaims(claimsOf(['붉은 홍조', '얼굴 윤곽 V라인']), {}, { search: fixed }));
    const [first, second] = text.split(/\n\[2\] /);
    expect(first.slice(first.indexOf('\n[1] '))).not.toContain('다이어트');
    expect(second).toContain('V라인');
    expect(second).not.toContain('(추가)');
    expect(second).not.toContain('참고');
  });

  it('reads MCP_TEXT_LIMIT, falling back to the default for anything unusable', () => {
    expect(textLimitFrom(undefined)).toBe(TEXT_LIMIT);
    expect(textLimitFrom('5800')).toBe(5800);
    expect(textLimitFrom(' 20000 ')).toBe(20000);
    for (const bad of ['', 'abc', '999', '5800.5', '-1', '2000000']) expect(textLimitFrom(bad)).toBe(TEXT_LIMIT);
  });
});

describe('related clauses (참조)', () => {
  const fixed = (ids: string[]) => async () => ({
    status: 'ok' as const, mode: 'keyword_only' as const, corpus_version: CORPUS_VERSION, limitations: [],
    results: ids.map((id) => ({ ...REGULATION_CHUNKS.find((chunk) => chunk.id === id)!, id, matched_by: ['keyword' as const], vector_score: null, score: 1 })),
  }) as unknown as SearchOutcome;
  const functional = unit('지침_별표1_기능성오인');
  const disease = unit('지침_별표1_의약품오인_질병의학적효능');
  const exception = unit('지침_별표2_실증대상_1_기능성자료');
  const textFor = async (claim: string, ids: string[]) => formatClaims(await searchClaims(claimsOf([claim]), {}, { search: fixed(ids) })).text;

  it('resolves every 참조 to another clause and keeps it out of the embedded and keyword-indexed text', () => {
    const withRefs = REGULATION_CHUNKS.filter((chunk) => chunk.refs.length > 0);
    expect(withRefs.length).toBeGreaterThan(0);
    for (const chunk of withRefs) {
      for (const ref of chunk.refs) {
        expect(REGULATION_UNITS.find((candidate) => candidate.unitId === ref.unitId)?.unit).toBe(ref.unit);
        expect(ref.unitId).not.toBe(chunk.unitId);
        expect(embeddingText(chunk)).not.toContain(ref.note);
      }
    }
  });

  it('points from 기능성 오인 to 의약품 오인 when a 기미 claim did not find it, once per clause', async () => {
    const text = await textFor('주근깨가 옅어지는 화이트닝 세럼', [functional.chunkIds[0], exception.chunkIds[0]]);
    expect(text.match(new RegExp(`참조 → ${disease.unitId} `, 'g'))).toHaveLength(1);
    expect(text).toContain('심사(보고)를 받지 않은 제품에는 예외가 적용되지 않습니다');
  });

  it('points from 의약품 오인 back to the 별표 2 exception', async () => {
    expect(await textFor('기미 개선 크림', [disease.chunkIds[0]])).toContain(`참조 → ${exception.unitId} `);
  });

  it('still states the condition once when the related clauses are already results, naming the result', async () => {
    const text = await textFor('기미 3주 만에 연해짐', [functional.chunkIds[0], exception.chunkIds[0], disease.chunkIds[0]]);
    expect(text.match(/참조 →/g)).toHaveLength(1);
    expect(text).toContain(`참조 → ${disease.unitId} (결과 1-3): `);
    expect(text).toContain('심사(보고)를 받지 않은 제품에는 예외가 적용되지 않습니다');
  });

  it('prefers a pointer to a clause the search left out', async () => {
    // 의약품 오인 points to 별표 2 1. (left out); 기능성 오인 points to 의약품 오인 (a result). One line, to 별표 2 1.
    const text = await textFor('기미 개선 크림', [disease.chunkIds[0], functional.chunkIds[0]]);
    expect(text.match(/참조 →/g)).toHaveLength(1);
    expect(text).toContain(`참조 → ${exception.unitId} 관리지침`);
  });

  it('adds nothing when the claim has no trigger word', async () => {
    // 잡티 and 미백 alone are not 의약품 오인: makeup and functional claims must not pick up the pointer.
    expect(await textFor('잡티를 커버해 화사하게 톤업', [functional.chunkIds[0]])).not.toContain('참조 →');
    expect(await textFor('미백 화이트닝 크림', [functional.chunkIds[0], exception.chunkIds[0], disease.chunkIds[0]])).not.toContain('참조 →');
  });
});

describe('getRegulation', () => {
  it('returns the whole clause for a unit or chunk id and nothing for an unknown id', () => {
    const law14 = unit('화장품법_제14조_표시광고_실증');
    const document = getRegulation(`${law14.unitId}-p2`)!;
    expect(document.unit_id).toBe(law14.unitId);
    expect(document.parts.map((part) => part.id)).toEqual(law14.chunkIds);
    expect(document.parts[0].text).toContain('실증할 수 있어야 한다');
    expect(document.source_url).toContain('law.go.kr');
    expect(document.legal_basis.join()).toContain('제14조');
    expect(getRegulation('r999')).toBeUndefined();
  });
});

describe('regulation search tools (one claim or many, same contract)', () => {
  const product = { name: '○○크림', type: 'skin_care', functional_types: ['non_functional'] } as const;
  const mcpEnv = (extra: Partial<Env> = {}): Env => ({ ...(baseEnv as unknown as Env), MCP_API_KEY: mcpKey, ...extra });
  const batch = (args: unknown, extra: Partial<Env> = {}) => callTool('search_regulations_batch', args, mcpEnv(extra));

  it('searches three claims in order, embedding all claim texts in one AI call', async () => {
    const claims = ['흉터 자국이 사라져요', '인체적용시험 보고서', '피부과 전문의 추천 크림'];
    const ai = fakeAi();
    const message = await batch({ product, claim_texts: claims, include_details: true }, { AI: ai as unknown as Ai });
    const result = message.result;
    expect(result.isError).toBeFalsy();
    const outcome = result.structuredContent;
    expect(outcome.product).toEqual(product);
    expect(outcome.corpus_version).toBe(CORPUS_VERSION);
    expect(outcome.claims.map((claim: { claim_text: string }) => claim.claim_text)).toEqual(claims);
    for (const claim of outcome.claims) {
      expect(claim.status).toBe('ok');
      expect(claim.mode).toBe('hybrid');
      expect(claim.errors).toEqual([]);
      expect(claim.results.length).toBeGreaterThan(0);
      expect(claim.results.length).toBeLessThanOrEqual(3);
      expect(claim.limitations.join()).not.toContain('키워드 검색만 사용');
      for (const hit of claim.results) {
        expect(Object.keys(hit).sort()).toEqual(['chunk_id', 'effective_from', 'effective_to', 'kind', 'legal_basis', 'matched_by', 'section', 'source_title', 'source_url', 'text', 'vector_score']);
        expect(hit.chunk_id).toMatch(/^r\d{3}-p\d+$/);
        expect(hit.text.length).toBeLessThanOrEqual(400);
        if (hit.effective_from !== null) expect(hit.effective_from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
    const queryCalls = ai.calls.filter((call) => claims.some((claim) => call.texts.includes(claim)));
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].texts).toEqual(claims);
    expect(result.content[0].text).toContain('[3] 피부과 전문의 추천 크림');
  });

  it('marks only the failing claim as error and keeps the others', async () => {
    const claims = ['인체적용시험 보고서', '실패할 주장', '피부과 전문의 추천'];
    const search: typeof searchRegulations = async (query, options, bindings) => {
      if (query === '실패할 주장') throw new Error('synthetic failure');
      return searchRegulations(query, options, bindings);
    };
    const outcome = await searchClaims({ product: { ...product, functional_types: ['non_functional'] }, claim_texts: claims }, {}, { search });
    expect(outcome.claims.map((claim) => claim.status)).toEqual(['ok', 'error', 'ok']);
    expect(outcome.claims[1]).toMatchObject({ mode: null, results: [], errors: [{ code: 'SEARCH_FAILED' }] });
    expect(JSON.stringify(outcome.claims[1])).not.toContain('synthetic');
  });

  it('reports keyword-only search when Workers AI is missing or fails, still as ok', async () => {
    const unbound = await searchClaims({ product: { ...product, functional_types: ['non_functional'] }, claim_texts: ['인체적용시험 보고서'] }, {});
    expect(unbound.claims[0]).toMatchObject({ status: 'ok', mode: 'keyword_only' });
    expect(unbound.claims[0].limitations[0]).toMatch(/^키워드 검색만 사용: /);

    const ai = fakeAi({}, { fail: true });
    const failed = await searchClaims({ product: { ...product, functional_types: ['non_functional'] }, claim_texts: ['인체적용시험 보고서', '보습 효과'] }, { ai });
    expect(failed.claims.every((claim) => claim.limitations[0] === '키워드 검색만 사용: 의미 검색 중 오류가 났습니다.')).toBe(true);
    expect(ai.calls).toHaveLength(1);
  });

  it('separates no results from errors', async () => {
    const outcome = await searchClaims({ product: { ...product, functional_types: ['non_functional'] }, claim_texts: ['zzqx'] }, {});
    expect(outcome.claims[0]).toMatchObject({ status: 'no_results', results: [], errors: [] });
  });

  it('adds date notes: revision date for guidelines, not-yet-effective rules and dispositions', async () => {
    const outcome = await searchClaims({ product: { ...product, functional_types: ['non_functional'] },
      claim_texts: ['의약품 오인 처분 사례', '인체 외 시험 자료', '피부 관련 금지표현'], top_k: 5 }, {}, { today: '2026-12-09' });
    const all = outcome.claims.flatMap((claim) => claim.limitations).join('\n');
    expect(all).toContain(NOTE_CASE);
    expect(all).toContain('아직 시행 전');
    expect(all).toContain(NOTE_REVISION_DATE);
    const caseHit = outcome.claims.flatMap((claim) => claim.results).find((hit) => hit.source_title.includes('행정처분'))!;
    expect(caseHit.effective_from).toBeNull();
    const skin = REGULATION_CHUNKS.find((chunk) => chunk.unit === '지침_별표1_의약품오인_피부관련표현')!;
    expect(skin).toMatchObject({ section: '[별표 1] 의약품 오인-피부 관련 표현', effectiveFrom: '2026-11-30', dateBasis: 'revision' });
    const law14 = REGULATION_CHUNKS.find((chunk) => chunk.unit === '화장품법_제14조_표시광고_실증')!;
    expect(law14).toMatchObject({ sourceTitle: '화장품법', effectiveFrom: '2026-11-27', dateBasis: 'effective' });
    expect(law14.section.startsWith('제14조')).toBe(true);
  });

  it('rejects empty or blank claims and invalid products, but not many claims', async () => {
    const rejected = async (args: unknown) => {
      const message = await batch(args);
      return Boolean(message.error ?? message.result.isError);
    };
    expect(await rejected({ product, claim_texts: Array.from({ length: 11 }, (_, i) => `주장 ${i}`) })).toBe(false);
    expect(await rejected({ product, claim_texts: [] })).toBe(true);
    expect(await rejected({ product, claim_texts: ['  '] })).toBe(true);
    expect(await rejected({ product, claim_texts: ['가'.repeat(301)] })).toBe(true);
    expect(await rejected({ product, claim_texts: ['보습'], top_k: 6 })).toBe(true);
    for (const bad of [
      { ...product, functional_types: ['non_functional', 'whitening'] },
      { ...product, functional_types: ['whitening', 'whitening'] },
      { ...product, functional_types: [] },
      { ...product, type: 'medicine' },
      { ...product, name: ' ' },
      { ...product, extra: true },
    ]) {
      expect(await rejected({ product: bad, claim_texts: ['보습'] })).toBe(true);
    }
    expect(await rejected({ product: { ...product, functional_types: ['whitening', 'wrinkle_improvement'] }, claim_texts: ['보습'] })).toBe(false);
  });

  it('returns every claim within the text limit, shrinking excerpts first, and embeds claims 50 per AI call', async () => {
    const claims = Array.from({ length: 60 }, (_, i) => `광고 표시 화장품 표현 실증 자료 시험 ${i} ${'효능 '.repeat(40)}`.slice(0, 300));
    const raw = await searchClaims({ product: { ...product, functional_types: ['non_functional'] }, claim_texts: claims, top_k: 5 }, {});
    expect(raw.claims.reduce((sum, claim) => sum + claim.results.length, 0)).toBe(300);
    const full = formatClaims(raw, { details: true });
    expect(full.structured).toBe(raw);
    const { text } = formatClaims(raw, { limit: 40_000 });
    expect(text).toContain('[60]');
    expect(text).toContain('60-5 ');
    const tight = formatClaims(raw, { limit: 15_000 }).text;
    expect(tight).toContain('[60]');
    expect(tight).toContain('출력 길이 제한으로 발췌를');
    expect(tight.length).toBeLessThan(text.length);

    const ai = fakeAi();
    const message = await batch({ product, claim_texts: claims, top_k: 5 }, { AI: ai as unknown as Ai });
    const result = message.result.structuredContent;
    expect(result.claims).toHaveLength(60);
    expect(result.claims.every((claim: { mode: string; results: unknown[] }) => claim.mode === 'hybrid' && claim.results.length === 5)).toBe(true);
    expect(Object.keys(result.claims[0].results[0]).sort()).toEqual(['chunk_id', 'kind']);
    expect(message.result.content[0].text.length).toBeLessThanOrEqual(TEXT_LIMIT);
    // MCP_TEXT_LIMIT reaches the tool: a higher limit keeps more of the excerpts.
    const roomy = await batch({ product, claim_texts: claims, top_k: 5 }, { AI: ai as unknown as Ai, MCP_TEXT_LIMIT: '60000' });
    expect(roomy.result.content[0].text.length).toBeGreaterThan(TEXT_LIMIT);
    expect(roomy.result.content[0].text).not.toContain('출력 길이 제한');
    const queries = claims.map(normalizeQuery);
    const queryCalls = ai.calls.filter((call) => call.texts.some((text) => queries.includes(text)));
    expect(queryCalls.map((call) => call.texts.length)).toEqual([EMBEDDING_BATCH, 60 - EMBEDDING_BATCH]);
  });

  it('answers one claim through search_regulations exactly as search_regulations_batch does', async () => {
    const id = unit('지침_별표1_의약품오인_피부관련표현').chunkIds[0];
    const claim = '흉터 자국을 없애 줘요';
    const options = { product, kinds: ['guideline', 'case'], top_k: 4 };
    const single = await callTool('search_regulations', { claim_text: claim, ...options, include_details: true }, mcpEnv({ AI: fakeAi({ [claim]: { [id]: 0.8 } }) as unknown as Ai }));
    resetSemanticCache();
    const many = await callTool('search_regulations_batch', { claim_texts: [claim], ...options, include_details: true }, mcpEnv({ AI: fakeAi({ [claim]: { [id]: 0.8 } }) as unknown as Ai }));
    expect(single.result.structuredContent).toEqual(many.result.structuredContent);
    expect(single.result.content[0].text).toBe(many.result.content[0].text);
    const [first] = single.result.structuredContent.claims[0].results;
    expect(first).toMatchObject({ chunk_id: id, kind: 'guideline', vector_score: 0.8 });
    expect(first.matched_by).toContain('vector');
    expect(first.legal_basis.join()).toContain('제13조제1항제1호');
    expect(single.result.structuredContent.claims[0].results.every((hit: { kind: string }) => ['guideline', 'case'].includes(hit.kind))).toBe(true);
  });

  it('rejects the same invalid input on both tools', async () => {
    for (const [name, base] of [['search_regulations', { claim_text: '보습' }], ['search_regulations_batch', { claim_texts: ['보습'] }]] as const) {
      for (const bad of [{ product: { ...product, functional_types: ['non_functional', 'whitening'] } }, { product, top_k: 6 }, { product, kinds: ['blog'] }, {}]) {
        const message = await callTool(name, { ...base, ...bad }, mcpEnv());
        expect(message.error ?? message.result.isError).toBeTruthy();
      }
      expect((await callTool(name, { ...base, product }, mcpEnv())).result.isError).toBeFalsy();
    }
    const blank = await callTool('search_regulations', { claim_text: ' ', product }, mcpEnv());
    expect(blank.error ?? blank.result.isError).toBeTruthy();
  });
});
