import type { RegulationChunk } from './types';

// BM25 over Hangul character bigrams plus whole Latin/number tokens.
// Korean ad phrases and regulation text rarely share whole words ("재생시켜요" vs "재생"),
// so bigrams match across particles and endings without a morphological analyzer.
const K1 = 1.2;
const B = 0.75;

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const run of text.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []) {
    const hangul = run.match(/\p{Script=Hangul}+|[^\p{Script=Hangul}]+/gu) ?? [];
    for (const piece of hangul) {
      if (/\p{Script=Hangul}/u.test(piece)) {
        if (piece.length === 1) tokens.push(piece);
        for (let i = 0; i + 1 < piece.length; i += 1) tokens.push(piece.slice(i, i + 2));
      } else if (piece.length > 1 || /\p{N}/u.test(piece)) {
        tokens.push(piece);
      }
    }
  }
  return tokens;
}

export interface KeywordIndex {
  search(query: string, allowed?: (chunk: RegulationChunk) => boolean): { chunk: RegulationChunk; score: number }[];
}

export function buildKeywordIndex(chunks: readonly RegulationChunk[]): KeywordIndex {
  const docs = chunks.map((chunk) => {
    const counts = new Map<string, number>();
    // The header carries the clause name and source; weight it like body text.
    for (const token of tokenize(`${chunk.header}\n${chunk.aliases.join(' ')}\n${chunk.text}`)) counts.set(token, (counts.get(token) ?? 0) + 1);
    let length = 0;
    for (const count of counts.values()) length += count;
    return { chunk, counts, length };
  });
  const average = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(docs.length, 1);
  const documentFrequency = new Map<string, number>();
  for (const doc of docs) for (const token of doc.counts.keys()) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);

  return {
    search(query, allowed = () => true) {
      const terms = [...new Set(tokenize(query))];
      const scored: { chunk: RegulationChunk; score: number }[] = [];
      for (const doc of docs) {
        if (!allowed(doc.chunk)) continue;
        let score = 0;
        for (const term of terms) {
          const tf = doc.counts.get(term);
          if (!tf) continue;
          const df = documentFrequency.get(term) ?? 0;
          const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
          score += idf * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * doc.length / average));
        }
        if (score > 0) scored.push({ chunk: doc.chunk, score });
      }
      return scored.sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id));
    },
  };
}
