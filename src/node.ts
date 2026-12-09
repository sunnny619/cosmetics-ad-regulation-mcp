// Node entry for container hosting (the platform's "Git 소스 빌드" builds the Dockerfile and runs this).
// It serves the same fetch handler as the Cloudflare Worker; only the embedding connection differs:
// Workers AI is reached over its REST API when CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_API_TOKEN are set.
// Semantic search never stops the server from starting: bad credentials or a blocked network leave it keyword-only,
// and /health plus the boot log say which state it is in.
import { serve } from '@hono/node-server';
import worker, { type Env } from './index';
import { resilientAi, semanticOff, type ResilientAi, type SemanticStatus } from './regulation/resilient-ai';
import { corpusEmbeddings } from './regulation/semantic';
import { workersAiRest } from './regulation/workers-ai-rest';

// Typed locally so the Worker tsconfig (workers-types) does not need Node's global types.
declare const process: { env: Record<string, string | undefined>; on(event: string, listener: () => void): void; exit(code: number): never };

const env = process.env;
// The platform reserves 8080 for itself, so the container listens on 8000 (its "컨테이너 포트").
// MCP_PORT comes first so a PORT variable injected by the platform cannot move the server onto 8080.
const port = Number(env.MCP_PORT ?? env.PORT ?? 8000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MCP_PORT must be an integer between 1 and 65535');
const gatewayAuth = env.MCP_AUTH_MODE === 'platform';

let semantic: ResilientAi | undefined;
let offStatus: SemanticStatus = semanticOff('NOT_CONFIGURED');
const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
const apiToken = env.CLOUDFLARE_AI_API_TOKEN?.trim();
if (accountId && apiToken) {
  try {
    semantic = resilientAi(workersAiRest({ accountId, apiToken, timeoutMs: 8_000 }));
  } catch {
    // Wrong id/token format: start keyword-only rather than crash; the reason shows in /health and the log.
    offStatus = semanticOff('INVALID_CREDENTIALS');
  }
}
const semanticStatus = (): SemanticStatus => semantic?.status() ?? offStatus;
const bindings: Env = { MCP_API_KEY: env.MCP_API_KEY, AI: semantic?.ai as Env['AI'], MCP_AUTH_MODE: env.MCP_AUTH_MODE, MCP_TEXT_LIMIT: env.MCP_TEXT_LIMIT };

// The handler only uses waitUntil for background warm-up; in a long-lived process a detached promise is enough.
const ctx = { waitUntil: (promise: Promise<unknown>) => { promise.catch(() => undefined); }, passThroughOnException: () => undefined } as unknown as ExecutionContext;

const log = (event: string) => console.log(JSON.stringify({ event, semantic: semanticStatus() }));

// Embed the corpus at boot, retrying in the background until it works (5 s, 15 s, 30 s, then every 60 s).
// Searches meanwhile answer from keywords and say so in their `mode`.
const RETRY_MS = [5_000, 15_000, 30_000, 60_000];
function warmUp(attempt = 0): void {
  if (!semantic) return;
  // The warm-up keeps its own schedule: without this, the 60 s cool-down from the first failure would swallow
  // the 5 s, 15 s and 30 s retries and the first real retry would come after about two minutes.
  if (attempt > 0) semantic.retryNow();
  corpusEmbeddings(semantic.ai).then(() => {
    semantic!.markReady();
    log('semantic_ready');
  }, () => {
    if (attempt === 0 || attempt % 10 === 0) log('semantic_unavailable');
    const timer = setTimeout(() => warmUp(attempt + 1), RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]) as unknown as { unref?: () => void };
    timer.unref?.();
  });
}

async function handle(request: Request): Promise<Response> {
  const response = await worker.fetch(request, bindings, ctx);
  const path = new URL(request.url).pathname;
  if (request.method !== 'GET' || (path !== '/health' && path !== '/') || !response.ok) return response;
  // Add the live semantic state to the health report (state and error code only, never credentials).
  const body = await response.json() as Record<string, unknown>;
  const status = semanticStatus();
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return Response.json({ ...body, semantic_search: status.state === 'ready', semantic: status }, { status: response.status, headers });
}

const server = serve({ fetch: handle, port, hostname: '0.0.0.0' }, (info) => {
  console.log(JSON.stringify({
    event: 'listening', port: info.port,
    auth: gatewayAuth ? 'platform_gateway' : (env.MCP_API_KEY ? 'bearer_key' : 'missing_key_requests_rejected'),
    semantic: semanticStatus(),
  }));
  warmUp();
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
