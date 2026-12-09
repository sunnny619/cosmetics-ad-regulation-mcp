import type { EmbeddingAi } from './semantic';

// Workers AI over its REST API, for running outside Cloudflare (the platform's Git-source container).
// It exposes the same `run(model, input)` shape as the Workers AI binding, so the same bge-m3 vectors and the same
// search code are used in both places. Without credentials the server stays keyword-only, as it does without a binding.

export interface WorkersAiRestOptions {
  accountId: string;
  apiToken: string;
  /** Per-call timeout; a slow call fails the semantic half and the search answers from keywords. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const API = 'https://api.cloudflare.com/client/v4/accounts';

export function workersAiRest(options: WorkersAiRestOptions): EmbeddingAi {
  const { accountId, apiToken, timeoutMs = 10_000, fetchImpl = fetch } = options;
  if (!/^[0-9a-f]{32}$/i.test(accountId)) throw new Error('CLOUDFLARE_ACCOUNT_ID must be the 32-character account id');
  if (apiToken.length < 20 || /\s/.test(apiToken)) throw new Error('CLOUDFLARE_AI_API_TOKEN looks invalid');
  return {
    run: (async (model: string, input: unknown) => {
      const response = await fetchImpl(`${API}/${accountId}/ai/run/${model}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await response.json().catch(() => null) as { success?: boolean; result?: unknown } | null;
      // Never echo the response body: it can carry account details. The status code is enough to diagnose.
      if (!response.ok || !body?.success || !body.result) throw new Error(`WORKERS_AI_REST_${response.status}`);
      return body.result;
    }) as EmbeddingAi['run'],
  };
}
