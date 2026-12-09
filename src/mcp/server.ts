import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { secretMatches, validKey } from '../auth';
import {
  BATCH_DEFAULT_TOP_K, BATCH_MAX_CLAIMS, BATCH_MAX_TOP_K, formatBatch, searchRegulationsBatch,
} from '../regulation/batch';
import { formatSearch, getRegulation, MAX_TOP_K, searchRegulations, type SearchBindings } from '../regulation/search';
import { productSchema } from '../shared/contracts/types';
import { REGULATION_KINDS } from '../regulation/types';

export const SERVER_NAME = 'cosmetics-ad-regulation';
export const SERVER_VERSION = '1.0.0';
const MAX_ECHO_LENGTH = 2_000;
const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const searchHit = z.object({
  id: z.string(), unit_id: z.string(), unit: z.string(), kind: z.enum(REGULATION_KINDS), kind_label: z.string(),
  title: z.string(), edition: z.string(), part: z.number().int(), parts: z.number().int(), source_url: z.string().nullable(),
  notes: z.array(z.string()), legal_basis: z.array(z.string()), text: z.string(), matched_by: z.array(z.enum(['vector', 'keyword'])),
  vector_score: z.number().nullable(), score: z.number(),
}).strict();

const searchOutput = z.object({
  status: z.enum(['ok', 'no_results']), mode: z.enum(['hybrid', 'keyword_only']), corpus_version: z.string(),
  results: z.array(searchHit), limitations: z.array(z.string()),
}).strict();

const documentOutput = z.object({
  unit_id: z.string(), unit: z.string(), kind: z.enum(REGULATION_KINDS), kind_label: z.string(), title: z.string(),
  parts: z.array(z.object({ id: z.string(), header: z.string(), text: z.string() }).strict()),
  legal_basis: z.array(z.string()),
  source_url: z.string().nullable(), corpus_version: z.string(),
}).strict();

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable();

const batchOutput = z.object({
  product: productSchema,
  corpus_version: z.string(),
  claims: z.array(z.object({
    claim_text: z.string(),
    status: z.enum(['ok', 'no_results', 'error']),
    results: z.array(z.object({
      chunk_id: z.string(), text: z.string().max(400), source_title: z.string(), section: z.string(),
      source_url: z.string().nullable(), effective_from: isoDate, effective_to: isoDate,
    }).strict()),
    limitations: z.array(z.string()),
    errors: z.array(z.object({ code: z.string(), message: z.string() }).strict()),
  }).strict()),
}).strict();

function createServer(bindings: SearchBindings): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool('search_regulations', {
    title: '화장품 광고 규정 검색',
    description: [
      '화장품법·시행규칙(별표 5·7)·표시광고 실증 규정·표시광고 관리 지침(별표 1·2)·행정처분 사례에서',
      '광고 문구와 관련된 조항을 의미 검색과 키워드 검색으로 찾습니다.',
      'query에는 광고 문구 원문이나 규정 용어(예: "의약품 오인 표현", "인체적용시험 보고서")를 넣습니다.',
      '금지·준수 조항에는 위반 시 적용될 수 있는 법 조항·시행규칙 별표 목·처분 기준·벌칙(legal_basis)이 붙습니다.',
      '찾지 못하면 다른 표현으로 한 번 더 검색합니다. 결과는 근거 원문과 참고 조문이며 위반 여부 판정이 아닙니다.',
      '원문 전체가 필요하면 결과의 id로 get_regulation을 호출합니다.',
    ].join(' '),
    inputSchema: z.object({
      query: z.string().min(1).max(300).regex(/\S/, '검색어를 입력해 주세요.'),
      kinds: z.array(z.enum(REGULATION_KINDS)).min(1).max(REGULATION_KINDS.length).optional()
        .describe('자료 종류 제한: law(화장품법), enforcement_rule(시행규칙), substantiation_rule(실증 규정), guideline(관리 지침), case(처분 사례)'),
      top_k: z.number().int().min(1).max(MAX_TOP_K).optional().describe(`돌려받을 조각 수. 기본 5, 최대 ${MAX_TOP_K}`),
    }).strict(),
    outputSchema: searchOutput,
    annotations: READ_ONLY,
  }, async ({ query, kinds, top_k }) => {
    const outcome = await searchRegulations(query, { kinds, topK: top_k }, bindings);
    return { content: [{ type: 'text', text: formatSearch(outcome) }], structuredContent: { ...outcome } };
  });

  server.registerTool('search_regulations_batch', {
    title: '광고 주장 일괄 규정 검색',
    description: [
      `광고 주장 문구 여러 개(최대 ${BATCH_MAX_CLAIMS}개)를 한 번에 규정 검색합니다. 주장마다 관련 조항 발췌(최대 400자),`,
      '자료명·조항·출처·적용 시점을 돌려줍니다. product는 판단용으로 그대로 돌려주며 검색 순위에는 쓰지 않습니다.',
      '주장별 status: ok(결과 있음), no_results(검색은 됐으나 결과 없음), error(그 주장만 검색 실패).',
      'limitations에 "키워드 검색만 사용"이 있으면 의미 검색 없이 찾은 결과입니다. 원문 전체는 get_regulation(chunk_id).',
      '결과는 근거 발췌이며 위반 판정이 아닙니다.',
    ].join(' '),
    inputSchema: z.object({
      product: productSchema,
      claim_texts: z.array(z.string().min(1).max(300).regex(/\S/, '공백이 아닌 주장 문구를 입력해 주세요.'))
        .min(1).max(BATCH_MAX_CLAIMS),
      top_k: z.number().int().min(1).max(BATCH_MAX_TOP_K).optional()
        .describe(`주장당 결과 수. 기본 ${BATCH_DEFAULT_TOP_K}, 최대 ${BATCH_MAX_TOP_K}`),
    }).strict(),
    outputSchema: batchOutput,
    annotations: READ_ONLY,
  }, async (input) => {
    const { text, outcome } = formatBatch(await searchRegulationsBatch(input, bindings));
    return { content: [{ type: 'text', text }], structuredContent: { ...outcome } };
  });

  server.registerTool('get_regulation', {
    title: '규정 조항 원문 조회',
    description: 'search_regulations 결과의 id(예: r012 또는 r012-p2)로 그 조항의 원문 전체와 출처를 돌려줍니다.',
    inputSchema: z.object({
      id: z.string().regex(/^r\d{3}(-p\d{1,2})?$/, 'r012 또는 r012-p2 형식의 id를 입력해 주세요.'),
    }).strict(),
    outputSchema: documentOutput,
    annotations: READ_ONLY,
  }, async ({ id }) => {
    const document = getRegulation(id);
    if (!document) {
      return { isError: true, content: [{ type: 'text', text: `${id}에 해당하는 조항이 없습니다. search_regulations 결과의 id를 사용하세요.` }] };
    }
    const text = [
      `${document.unit_id} · ${document.kind_label} · ${document.title}`,
      ...document.legal_basis.map((basis) => `위반 시 적용될 수 있는 조문: ${basis}`),
      ...document.parts.map((part) => `\n[${part.header}]\n${part.text}`),
    ].join('\n');
    return { content: [{ type: 'text', text }], structuredContent: { ...document } };
  });

  server.registerTool('echo', {
    title: 'MCP 연결 확인',
    description: '연결 테스트용입니다. text를 그대로 반환하며 검색이나 외부 호출을 하지 않습니다.',
    inputSchema: z.object({
      text: z.string().min(1).max(MAX_ECHO_LENGTH).regex(/\S/, '공백이 아닌 문구를 입력해 주세요.'),
    }).strict(),
    outputSchema: z.object({ text: z.string() }).strict(),
    annotations: READ_ONLY,
  }, async ({ text }) => ({ content: [{ type: 'text', text }], structuredContent: { text } }));

  return server;
}

const HANDLER_OPTIONS = { legacy: 'stateless', maxRequestBodySize: 32 * 1024 } as const;

function rejected(status: number, message: string): Response {
  return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }, {
    status,
    headers: { ...PRIVATE_HEADERS, ...(status === 401 ? { 'WWW-Authenticate': 'Bearer realm="mcp"' } : {}) },
  });
}

export async function handleMcpRequest(request: Request, apiKey: string | undefined, bindings: SearchBindings = {}): Promise<Response> {
  // Server-to-server clients send no Origin. Browser origins must match this endpoint exactly.
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== new URL(request.url).origin) return rejected(403, '허용되지 않은 Origin입니다.');
  if (!validKey(apiKey)) return rejected(503, 'MCP 인증 설정이 필요합니다.');
  const token = request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token || token.length > 512 || !await secretMatches(token, apiKey)) return rejected(401, 'MCP 인증 정보를 확인해 주세요.');

  // Stateless: the SDK creates a fresh server per exchange, so no session state lives in the isolate.
  const handler = createMcpHandler(() => createServer(bindings), HANDLER_OPTIONS);
  const response = await handler.fetch(request);
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(PRIVATE_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
