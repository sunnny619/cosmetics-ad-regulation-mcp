import type { EmbeddingAi } from './semantic';

// Guards the Workers AI REST connection used by the container (Git-source hosting).
// - A failed call opens a short cool-down: further calls fail at once, so searches fall back to keywords without
//   waiting for a timeout each time. The first call after the cool-down tries the network again.
// - The current state is reported (never the token or the response body) so /health and the boot log show whether
//   semantic search is actually working after a deployment.

export type SemanticState = 'off' | 'starting' | 'ready' | 'unavailable';

export interface SemanticStatus {
  state: SemanticState;
  /** WORKERS_AI_REST_<status>, TIMEOUT, NETWORK, INVALID_CREDENTIALS or COOLDOWN; null when the last call worked. */
  last_error: string | null;
  /** ISO time of the last success or failure. */
  checked_at: string | null;
}

export interface ResilientAi {
  ai: EmbeddingAi;
  status(): SemanticStatus;
  /** Marks the corpus embedding as finished: the state becomes ready. */
  markReady(): void;
  /** Ends the cool-down so the next call reaches the network (used by the boot warm-up's own retry schedule). */
  retryNow(): void;
}

export interface ResilientOptions {
  cooldownMs?: number;
  now?: () => number;
}

/** Short, secret-free code for an error thrown by the REST client or fetch. */
export function errorCode(error: unknown): string {
  if (error instanceof Error) {
    if (/^WORKERS_AI_REST_\d+$/.test(error.message)) return error.message;
    if (error.message === 'EMBEDDING_SHAPE_MISMATCH' || error.message === 'EMBEDDING_ZERO_VECTOR') return error.message;
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'TIMEOUT';
  }
  return 'NETWORK';
}

export function resilientAi(inner: EmbeddingAi, options: ResilientOptions = {}): ResilientAi {
  const { cooldownMs = 60_000, now = Date.now } = options;
  let state: SemanticState = 'starting';
  let lastError: string | null = null;
  let checkedAt: number | null = null;
  let blockedUntil = 0;

  const run = (async (model: string, input: unknown) => {
    if (now() < blockedUntil) throw new Error('WORKERS_AI_COOLDOWN');
    try {
      const result = await (inner.run as (m: string, i: unknown) => Promise<unknown>)(model, input);
      lastError = null;
      checkedAt = now();
      return result;
    } catch (error) {
      lastError = errorCode(error);
      checkedAt = now();
      blockedUntil = now() + cooldownMs;
      if (state !== 'ready') state = 'unavailable';
      throw error;
    }
  }) as EmbeddingAi['run'];

  return {
    ai: { run },
    markReady: () => { state = 'ready'; },
    retryNow: () => { blockedUntil = 0; },
    status: () => ({
      state,
      last_error: lastError,
      checked_at: checkedAt === null ? null : new Date(checkedAt).toISOString(),
    }),
  };
}

/** Status for a server without usable credentials. */
export function semanticOff(reason: 'NOT_CONFIGURED' | 'INVALID_CREDENTIALS'): SemanticStatus {
  return { state: reason === 'NOT_CONFIGURED' ? 'off' : 'unavailable', last_error: reason === 'NOT_CONFIGURED' ? null : reason, checked_at: null };
}
