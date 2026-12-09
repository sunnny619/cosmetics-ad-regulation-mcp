// Node entry for container hosting (the platform's "Git 소스 빌드" builds the Dockerfile and runs this).
// It serves the same fetch handler as the Cloudflare Worker; only the embedding connection differs:
// Workers AI is reached over its REST API when CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_API_TOKEN are set.
import { serve } from '@hono/node-server';
import worker, { type Env } from './index';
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

let ai: Env['AI'];
if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_AI_API_TOKEN) {
  ai = workersAiRest({ accountId: env.CLOUDFLARE_ACCOUNT_ID, apiToken: env.CLOUDFLARE_AI_API_TOKEN }) as Env['AI'];
}
const bindings: Env = { MCP_API_KEY: env.MCP_API_KEY, AI: ai, MCP_AUTH_MODE: env.MCP_AUTH_MODE };

// The handler only uses waitUntil for background warm-up; in a long-lived process a detached promise is enough.
const ctx = { waitUntil: (promise: Promise<unknown>) => { promise.catch(() => undefined); }, passThroughOnException: () => undefined } as unknown as ExecutionContext;

// Embed the corpus once at boot so the first search does not pay for it. A failure is retried on the next request.
if (ai) corpusEmbeddings(ai).then(() => console.log('corpus embeddings ready'), () => console.error('CORPUS_EMBEDDING_FAILED'));

const server = serve({ fetch: (request: Request) => worker.fetch(request, bindings, ctx), port, hostname: '0.0.0.0' }, (info) => {
  console.log(JSON.stringify({
    event: 'listening', port: info.port, semantic_search: Boolean(ai),
    auth: gatewayAuth ? 'platform_gateway' : (env.MCP_API_KEY ? 'bearer_key' : 'missing_key_requests_rejected'),
  }));
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
