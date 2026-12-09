import { describe, expect, it } from 'vitest';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, embed } from '../src/regulation/semantic';
import { workersAiRest } from '../src/regulation/workers-ai-rest';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TOKEN = 'synthetic-token-for-tests-only';

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

describe('workersAiRest', () => {
  it('calls the Workers AI REST endpoint and returns the result like the binding does', async () => {
    const data = [Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0))];
    const { calls, impl } = fakeFetch(200, { success: true, result: { shape: [1, EMBEDDING_DIMENSIONS], data } });
    const ai = workersAiRest({ accountId: ACCOUNT, apiToken: TOKEN, fetchImpl: impl });
    const [vector] = await embed(ai, ['보습 48시간']);
    expect(vector[0]).toBeCloseTo(1);
    expect(calls[0].url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/${EMBEDDING_MODEL}`);
    expect(calls[0].init.method).toBe('POST');
    expect(new Headers(calls[0].init.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ text: ['보습 48시간'] });
  });

  it('fails with only the status code, never the response body', async () => {
    const { impl } = fakeFetch(403, { success: false, errors: [{ message: 'account secret detail' }] });
    const ai = workersAiRest({ accountId: ACCOUNT, apiToken: TOKEN, fetchImpl: impl });
    const error = await ai.run(EMBEDDING_MODEL as never, { text: ['x'] } as never).catch((e: Error) => e);
    expect(String(error)).toContain('WORKERS_AI_REST_403');
    expect(String(error)).not.toContain('secret');
  });

  it('rejects malformed credentials at startup', () => {
    expect(() => workersAiRest({ accountId: 'not-an-id', apiToken: TOKEN })).toThrow('CLOUDFLARE_ACCOUNT_ID');
    expect(() => workersAiRest({ accountId: ACCOUNT, apiToken: 'short' })).toThrow('CLOUDFLARE_AI_API_TOKEN');
  });
});
