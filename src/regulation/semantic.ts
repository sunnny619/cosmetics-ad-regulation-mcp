import { CORPUS_VERSION, REGULATION_CHUNKS } from './corpus.generated';
import type { RegulationChunk } from './types';

// Exact semantic search over the bundled corpus.
// The corpus is small (dozens of chunks), so instead of an external vector DB the Worker embeds every chunk once
// per isolate, keeps the unit vectors in memory and scores a query against all of them with a dot product.
// That removes index creation, reindexing and eventual consistency, and the ranking is exact rather than approximate.
// (Embedding each list item separately was measured and dropped: with aliases it did not improve ranking.)

export const EMBEDDING_MODEL = '@cf/baai/bge-m3';
export const EMBEDDING_DIMENSIONS = 1024;
/** Texts embedded per Workers AI call; batches run in parallel. */
export const EMBEDDING_BATCH = 50;
const QUERY_CACHE_SIZE = 256;

export type EmbeddingAi = Pick<Ai, 'run'>;

/** Text embedded for a whole chunk: the header carries the clause name and source; aliases add everyday words. */
export function embeddingText(chunk: RegulationChunk): string {
  return [chunk.header, chunk.aliases.length > 0 ? `검색어: ${chunk.aliases.join(', ')}` : '', chunk.text].filter(Boolean).join('\n');
}


export async function embed(ai: EmbeddingAi, texts: string[]): Promise<Float32Array[]> {
  const output = await ai.run(EMBEDDING_MODEL, { text: texts }) as { data?: number[][] };
  const vectors = output?.data;
  if (!Array.isArray(vectors) || vectors.length !== texts.length
    || vectors.some((vector) => !Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS)) {
    throw new Error('EMBEDDING_SHAPE_MISMATCH');
  }
  return vectors.map(normalize);
}

/** Unit vector, so cosine similarity is a plain dot product. */
function normalize(values: number[]): Float32Array {
  let norm = 0;
  for (const value of values) norm += value * value;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm === 0) throw new Error('EMBEDDING_ZERO_VECTOR');
  const vector = new Float32Array(values.length);
  for (let i = 0; i < values.length; i += 1) vector[i] = values[i] / norm;
  return vector;
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

interface CorpusVectors {
  version: string;
  vectors: Float32Array[];
}

// One embedding run per isolate; concurrent first requests share it, and a failure is retried on the next request.
let corpusVectors: Promise<CorpusVectors> | undefined;
const queryCache = new Map<string, Float32Array>();

export function corpusEmbeddings(ai: EmbeddingAi): Promise<CorpusVectors> {
  if (!corpusVectors) {
    const texts = REGULATION_CHUNKS.map(embeddingText);
    const batches: string[][] = [];
    for (let start = 0; start < texts.length; start += EMBEDDING_BATCH) batches.push(texts.slice(start, start + EMBEDDING_BATCH));
    const pending = Promise.all(batches.map((batch) => embed(ai, batch)))
      .then((parts) => ({ version: CORPUS_VERSION, vectors: parts.flat() }));
    pending.catch(() => { if (corpusVectors === pending) corpusVectors = undefined; });
    corpusVectors = pending;
  }
  return corpusVectors;
}

async function queryEmbedding(ai: EmbeddingAi, query: string): Promise<Float32Array> {
  const cached = queryCache.get(query);
  if (cached) {
    // Refresh recency: Map keeps insertion order, so the first key is the least recently used.
    queryCache.delete(query);
    queryCache.set(query, cached);
    return cached;
  }
  const [vector] = await embed(ai, [query]);
  queryCache.set(query, vector);
  if (queryCache.size > QUERY_CACHE_SIZE) queryCache.delete(queryCache.keys().next().value!);
  return vector;
}

/**
 * Embeds every query not yet cached in a single Workers AI call, so a batch of claims costs one round trip.
 * Pass queries already normalized the way searchRegulations normalizes them, or the cache will miss.
 */
export async function prefetchQueryEmbeddings(ai: EmbeddingAi, queries: readonly string[]): Promise<number> {
  const missing = [...new Set(queries)].filter((query) => !queryCache.has(query));
  if (missing.length === 0) return 0;
  const vectors = await embed(ai, missing);
  missing.forEach((query, i) => queryCache.set(query, vectors[i]));
  while (queryCache.size > QUERY_CACHE_SIZE) queryCache.delete(queryCache.keys().next().value!);
  return missing.length;
}

/** Cosine similarity of the query to every chunk, best first. */
export async function semanticScores(ai: EmbeddingAi, query: string): Promise<{ chunk: RegulationChunk; score: number }[]> {
  const [corpus, vector] = await Promise.all([corpusEmbeddings(ai), queryEmbedding(ai, query)]);
  return REGULATION_CHUNKS
    .map((chunk, i) => ({ chunk, score: dot(vector, corpus.vectors[i]) }))
    .sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id));
}

/** Test hook: forget cached embeddings. */
export function resetSemanticCache(): void {
  corpusVectors = undefined;
  queryCache.clear();
}
