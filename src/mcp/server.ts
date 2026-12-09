import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { secretMatches, validKey } from '../auth';
import {
  DEFAULT_TOP_K, formatClaims, MAX_TOP_K, searchClaims, type RegulationSearchInput,
} from '../regulation/claims';
import { getRegulation, type SearchBindings } from '../regulation/search';
import { REGULATION_KINDS } from '../regulation/types';
import { productSchema } from '../shared/contracts/types';

export const SERVER_NAME = 'cosmetics-ad-regulation';
export const SERVER_VERSION = '2.0.0';
const MAX_ECHO_LENGTH = 2_000;
const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// search_regulations and search_regulations_batch share one contract: the same options and the same output.
// The only difference is one claim_text versus a claim_texts array.
const claimText = z.string().min(1).max(300).regex(/\S/, '공백이 아닌 광고 문구를 입력해 주세요.');
const searchOptions = {
  product: productSchema,
  kinds: z.array(z.enum(REGULATION_KINDS)).min(1).max(REGULATION_KINDS.length).optional()
    .describe('자료 종류 제한: law(화장품법), enforcement_rule(시행규칙), substantiation_rule(실증 규정), guideline(관리 지침), case(처분 사례)'),
  top_k: z.number().int().min(1).max(MAX_TOP_K).optional().describe(`주장당 결과 수. 기본 ${DEFAULT_TOP_K}, 최대 ${MAX_TOP_K}`),
  include_details: z.boolean().optional()
    .describe('평가·점검용. true면 구조화 결과에 발췌문·근거 조문·점수를 모두 담습니다. 에이전트 검토에는 쓰지 않습니다(응답이 길어져 잘릴 수 있음).'),
};

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable();

const regulationSearchOutput = z.object({
  product: productSchema,
  corpus_version: z.string(),
  claims: z.array(z.object({
    claim_text: z.string(),
    status: z.enum(['ok', 'no_results', 'error']),
    mode: z.enum(['hybrid', 'keyword_only']).nullable(),
    // Compact by default: chunk_id and kind. include_details adds the remaining fields.
    results: z.array(z.object({
      chunk_id: z.string(), kind: z.enum(REGULATION_KINDS), text: z.string().max(400).optional(), source_title: z.string().optional(),
      section: z.string().optional(), source_url: z.string().nullable().optional(), effective_from: isoDate.optional(),
      effective_to: isoDate.optional(), legal_basis: z.array(z.string()).optional(),
      matched_by: z.array(z.enum(['vector', 'keyword'])).optional(), vector_score: z.number().nullable().optional(),
    }).strict()),
    limitations: z.array(z.string()).optional(),
    errors: z.array(z.object({ code: z.string(), message: z.string() }).strict()),
  }).strict()),
}).strict();

const documentOutput = z.object({
  unit_id: z.string(), unit: z.string(), kind: z.enum(REGULATION_KINDS), kind_label: z.string(), title: z.string(),
  parts: z.array(z.object({ id: z.string(), header: z.string(), text: z.string() }).strict()),
  legal_basis: z.array(z.string()),
  source_url: z.string().nullable(), corpus_version: z.string(),
}).strict();

const SEARCH_DESCRIPTION = [
  '광고 문구가 어긋날 수 있는 규정을 화장품법·시행규칙(별표 5·7)·표시광고 실증 규정·표시광고 관리 지침(별표 1·2)·행정처분 사례에서',
  '의미 검색(bge-m3)과 키워드 검색으로 찾습니다. 주장마다 관련 조항과 그중 문구에 해당하는 부분의 발췌, 자료 종류·조항,',
  '위반 시 적용될 수 있는 조문(끝에 한 번 나열하고 문자로 가리킴)을 돌려줍니다. 앞 주장에서 나온 조항은 발췌 대신 그 번호를 가리킵니다. product는 검색 순위에 쓰지 않습니다.',
  '주장별 status: ok(결과 있음), no_results(검색은 됐으나 결과 없음), error(그 주장만 검색 실패). mode가 keyword_only면 의미 검색 없이 찾은 결과입니다.',
  '찾지 못하면 규정 용어로 바꿔 다시 검색합니다. 결과는 근거이며 위반 판정이 아닙니다. 원문 전체는 get_regulation(chunk_id).',
].join(' ');

/** Search bindings plus the text limit for search results (MCP_TEXT_LIMIT). */
export type ServerBindings = SearchBindings & { textLimit?: number };

function createServer(bindings: ServerBindings): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  const run = async ({ include_details, ...input }: RegulationSearchInput & { include_details?: boolean }) => {
    const { text, structured } = formatClaims(await searchClaims(input, bindings), { details: include_details, limit: bindings.textLimit });
    return { content: [{ type: 'text' as const, text }], structuredContent: { ...structured } };
  };

  server.registerTool('search_regulations', {
    title: '화장품 광고 규정 검색 (주장 1개)',
    description: `${SEARCH_DESCRIPTION} 주장 하나는 claim_text로, 여러 개는 search_regulations_batch로 보냅니다. 출력 형식은 두 도구가 같습니다.`,
    inputSchema: z.object({ claim_text: claimText, ...searchOptions }).strict(),
    outputSchema: regulationSearchOutput,
    annotations: READ_ONLY,
  }, async ({ claim_text, product, kinds, top_k, include_details }) => run({ product, claim_texts: [claim_text], kinds, top_k, include_details }));

  server.registerTool('search_regulations_batch', {
    title: '화장품 광고 규정 검색 (주장 여러 개)',
    description: `${SEARCH_DESCRIPTION} 주장 여러 개를 claim_texts로 한 번에 보냅니다(개수 제한 없음). 출력 형식은 search_regulations와 같습니다.`,
    inputSchema: z.object({ claim_texts: z.array(claimText).min(1), ...searchOptions }).strict(),
    outputSchema: regulationSearchOutput,
    annotations: READ_ONLY,
  }, async ({ claim_texts, product, kinds, top_k, include_details }) => run({ product, claim_texts, kinds, top_k, include_details }));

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

export interface AuthOptions {
  /** The hosting platform's gateway already authenticated the caller; skip this server's own key and Origin checks. */
  gatewayAuth?: boolean;
}

export async function handleMcpRequest(
  request: Request, apiKey: string | undefined, bindings: ServerBindings = {}, auth: AuthOptions = {},
): Promise<Response> {
  if (!auth.gatewayAuth) {
    // Server-to-server clients send no Origin. Browser origins must match this endpoint exactly.
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== new URL(request.url).origin) return rejected(403, '허용되지 않은 Origin입니다.');
    if (!validKey(apiKey)) return rejected(503, 'MCP 인증 설정이 필요합니다.');
    const token = request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (!token || token.length > 512 || !await secretMatches(token, apiKey)) return rejected(401, 'MCP 인증 정보를 확인해 주세요.');
  }

  // Stateless: the SDK creates a fresh server per exchange, so no session state lives in the isolate.
  const handler = createMcpHandler(() => createServer(bindings), HANDLER_OPTIONS);
  const response = await handler.fetch(request);
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(PRIVATE_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
