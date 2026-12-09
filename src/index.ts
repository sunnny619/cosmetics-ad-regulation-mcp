import { handleMcpRequest, SERVER_NAME, SERVER_VERSION } from './mcp/server';
import { CORPUS_VERSION, REGULATION_CHUNKS, REGULATION_UNITS } from './regulation/corpus.generated';
import { textLimitFrom } from './regulation/claims';
import { corpusEmbeddings } from './regulation/semantic';

export interface Env {
  /** Bearer key for /mcp: 32–512 characters without whitespace. */
  MCP_API_KEY?: string;
  /** Workers AI (bge-m3 embeddings). Without it search answers from keywords only and says so. */
  AI?: Ai;
  /**
   * "platform": the hosting platform's gateway authenticates callers and is the only route to this container,
   * so /mcp skips its own Bearer key and Origin checks. Any other value (or unset) keeps them (fail closed).
   */
  MCP_AUTH_MODE?: string;
  /** Character limit for search result text (default 18,000). Lower it, e.g. 5800, for builders without a harness. */
  MCP_TEXT_LIMIT?: string;
}

const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

function json(value: unknown, status: number, headers: Record<string, string> = {}): Response {
  return Response.json(value, { status, headers: { ...PRIVATE_HEADERS, ...headers } });
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path === '/mcp') {
        // Start embedding the corpus alongside the first request of a fresh isolate; later requests reuse it.
        if (env.AI && ctx) ctx.waitUntil(corpusEmbeddings(env.AI).then(() => undefined, () => undefined));
        return await handleMcpRequest(request, env.MCP_API_KEY, { ai: env.AI, textLimit: textLimitFrom(env.MCP_TEXT_LIMIT) }, { gatewayAuth: env.MCP_AUTH_MODE === 'platform' });
      }
      if (path === '/health' || path === '/') {
        if (request.method !== 'GET') return json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'GET 요청을 사용해 주세요.' } }, 405, { Allow: 'GET' });
        return json({
          name: SERVER_NAME, version: SERVER_VERSION, mcp_endpoint: '/mcp',
          corpus_version: CORPUS_VERSION, units: REGULATION_UNITS.length, chunks: REGULATION_CHUNKS.length,
          semantic_search: Boolean(env.AI),
        }, 200);
      }
      return json({ error: { code: 'NOT_FOUND', message: '요청 경로를 찾을 수 없습니다.' } }, 404);
    } catch {
      console.error('REQUEST_FAILED');
      return json({ error: { code: 'INTERNAL_ERROR', message: '요청을 처리하지 못했습니다.' } }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
