import worker, { type Env } from '../src/index';
import { REGULATION_CHUNKS, REGULATION_UNITS } from '../src/regulation/corpus.generated';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, embeddingText } from '../src/regulation/semantic';

export const mcpKey = 'synthetic-mcp-key-at-least-32-characters';
export const protocolVersion = '2025-11-25';

const chunkIndex = new Map(REGULATION_CHUNKS.map((chunk, i) => [embeddingText(chunk), i]));

/**
 * Deterministic stand-in for Workers AI bge-m3.
 * Chunk i embeds to the unit vector e_i; a query embeds so that its cosine similarity to each listed chunk is exactly
 * the given score (the remainder goes to a spare axis), so tests control the semantic ranking precisely.
 */
export function fakeAi(similarities: Record<string, Record<string, number>> = {}, options: { fail?: boolean; dimensions?: number } = {}) {
  const calls: { model: string; texts: string[] }[] = [];
  const run = async (model: string, input: { text: string[] }) => {
    calls.push({ model, texts: input.text });
    if (options.fail) throw new Error('synthetic AI outage');
    const dimensions = options.dimensions ?? EMBEDDING_DIMENSIONS;
    const data = input.text.map((text) => {
      const vector = new Array<number>(dimensions).fill(0);
      const index = chunkIndex.get(text);
      if (index !== undefined) {
        vector[index] = 1;
        return vector;
      }
      let used = 0;
      for (const [id, score] of Object.entries(similarities[text] ?? {})) {
        vector[REGULATION_CHUNKS.findIndex((chunk) => chunk.id === id)] = score;
        used += score * score;
      }
      vector[dimensions - 1] = Math.sqrt(Math.max(1 - used, 0));
      return vector;
    });
    return { data, shape: [data.length, dimensions] };
  };
  return { calls, run: run as unknown as Ai['run'], model: EMBEDDING_MODEL };
}

export const unit = (name: string) => {
  const found = REGULATION_UNITS.find((candidate) => candidate.unit === name);
  if (!found) throw new Error(`unknown unit ${name}`);
  return found;
};

export const headers = {
  Authorization: `Bearer ${mcpKey}`,
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  'MCP-Protocol-Version': protocolVersion,
};

export function rpc(method: string, params?: Record<string, unknown>, id: number | string = 1): Request {
  return new Request('https://example.test/mcp', {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params && { params }) }),
  });
}

export async function message(response: Response) {
  const text = await response.text();
  if (response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
    const data = text.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
    return JSON.parse(data.at(-1)!);
  }
  return JSON.parse(text);
}

export async function callTool(name: string, args: unknown, env: Env, id: number | string = 1) {
  return message(await worker.fetch(rpc('tools/call', { name, arguments: args }, id), env));
}
