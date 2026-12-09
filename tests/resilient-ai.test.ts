import { describe, expect, it } from 'vitest';
import { errorCode, resilientAi, semanticOff } from '../src/regulation/resilient-ai';
import type { EmbeddingAi } from '../src/regulation/semantic';

function fakeInner(outcomes: (unknown | Error)[]): { ai: EmbeddingAi; calls: () => number } {
  let calls = 0;
  const ai = { run: (async () => {
    const next = outcomes[Math.min(calls, outcomes.length - 1)];
    calls += 1;
    if (next instanceof Error) throw next;
    return next;
  }) as EmbeddingAi['run'] };
  return { ai, calls: () => calls };
}

const run = (ai: EmbeddingAi) => (ai.run as (m: string, i: unknown) => Promise<unknown>)('@cf/baai/bge-m3', { text: ['x'] });

describe('resilient Workers AI connection', () => {
  it('fails fast during the cool-down after a failure, then retries', async () => {
    let clock = 0;
    const inner = fakeInner([new Error('WORKERS_AI_REST_403'), { data: [[1]] }]);
    const guarded = resilientAi(inner.ai, { cooldownMs: 1000, now: () => clock });
    expect(guarded.status().state).toBe('starting');

    await expect(run(guarded.ai)).rejects.toThrow('WORKERS_AI_REST_403');
    expect(guarded.status()).toMatchObject({ state: 'unavailable', last_error: 'WORKERS_AI_REST_403' });

    await expect(run(guarded.ai)).rejects.toThrow('WORKERS_AI_COOLDOWN');
    expect(inner.calls()).toBe(1);

    clock = 1001;
    await expect(run(guarded.ai)).resolves.toEqual({ data: [[1]] });
    expect(inner.calls()).toBe(2);
    expect(guarded.status().last_error).toBeNull();
    guarded.markReady();
    expect(guarded.status().state).toBe('ready');
  });

  it('lets the warm-up end the cool-down early', async () => {
    const inner = fakeInner([new Error('WORKERS_AI_REST_503'), { data: [[1]] }]);
    const guarded = resilientAi(inner.ai, { cooldownMs: 60_000, now: () => 0 });
    await expect(run(guarded.ai)).rejects.toThrow();
    await expect(run(guarded.ai)).rejects.toThrow('WORKERS_AI_COOLDOWN');
    guarded.retryNow();
    await expect(run(guarded.ai)).resolves.toEqual({ data: [[1]] });
    expect(inner.calls()).toBe(2);
  });

  it('stays ready after a later query failure but reports the error', async () => {
    const guarded = resilientAi(fakeInner([{ data: [[1]] }, new Error('WORKERS_AI_REST_429')]).ai, { now: () => 0 });
    await run(guarded.ai);
    guarded.markReady();
    await expect(run(guarded.ai)).rejects.toThrow();
    expect(guarded.status()).toMatchObject({ state: 'ready', last_error: 'WORKERS_AI_REST_429' });
  });

  it('maps errors to short codes without details', () => {
    const timeout = new Error('signal timed out');
    timeout.name = 'TimeoutError';
    expect(errorCode(timeout)).toBe('TIMEOUT');
    expect(errorCode(new TypeError('fetch failed: secret-token-value'))).toBe('NETWORK');
    expect(errorCode(new Error('WORKERS_AI_REST_401'))).toBe('WORKERS_AI_REST_401');
    expect(semanticOff('INVALID_CREDENTIALS')).toMatchObject({ state: 'unavailable', last_error: 'INVALID_CREDENTIALS' });
    expect(semanticOff('NOT_CONFIGURED')).toMatchObject({ state: 'off', last_error: null });
  });
});
