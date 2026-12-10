// Builds src/regulation/corpus.generated.ts from data/regulations/*.md.
// Each .md file is one clause unit; its paragraphs (separated by a blank line) are parts,
// and each part starts with a one-line "[header | fields | ...]" label.
// Usage: node scripts/build-regulation-corpus.mjs [--check]
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const DATA = join(ROOT, 'data/regulations');
const OUT = join(ROOT, 'src/regulation/corpus.generated.ts');
const MAX_PART_CHARS = 1_000;
const ALIAS_PREFIX = '검색어:';

// Body lines that are metadata rather than clause text:
// - "검색어: a · b · c" lists everyday words for the clause (형벌 for 벌칙). Indexed for search, not shown.
//   Write aliases from the clause itself, never from evaluation queries.
// - "근거: …" is the provision and sanction that may apply if the expression is used. Shown with results and kept out
//   of embeddings and keyword search (every violation clause shares those article numbers).
// - "참조: a · b → <다른 조항 파일명> | 설명" points to a related clause. When a claim contains a or b, the result text
//   adds the pointer once per set of terms (src/regulation/claims.ts refLines). Shown only, never searched. Trigger words must come
//   from regulation wording (either clause or its aliases), never from evaluation queries.
const BASIS_PREFIX = '근거:';
const REF_PREFIX = '참조:';
const REF_LINE = /^(.+?)\s*→\s*(\S+)\s*\|\s*(.+)$/;
function splitMeta(lines, file) {
  const aliases = [];
  const legalBasis = [];
  const refs = [];
  const rest = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith(REF_PREFIX)) {
      const match = trimmed.slice(REF_PREFIX.length).trim().match(REF_LINE);
      if (!match) throw new Error(`${file}: 참조 줄은 "참조: 단어 · 단어 → 조항파일명 | 설명" 형식이어야 합니다.`);
      const terms = match[1].split(/[·,]/).map((term) => term.trim()).filter(Boolean);
      refs.push({ terms, unit: match[2], unitId: '', note: match[3].trim() });
    } else if (trimmed.startsWith(ALIAS_PREFIX)) {
      aliases.push(...trimmed.slice(ALIAS_PREFIX.length).split(/[·,]/).map((alias) => alias.trim()).filter(Boolean));
    } else if (trimmed.startsWith(BASIS_PREFIX)) {
      legalBasis.push(trimmed.slice(BASIS_PREFIX.length).trim());
    } else {
      rest.push(line);
    }
  }
  return { aliases, legalBasis, refs, rest };
}


const KINDS = [
  ['화장품법_', 'law'],
  ['시행규칙_', 'enforcement_rule'],
  ['실증규정_', 'substantiation_rule'],
  ['지침_', 'guideline'],
  ['처분사례_', 'case'],
];

function kindOf(unit) {
  const found = KINDS.find(([prefix]) => unit.startsWith(prefix));
  if (!found) throw new Error(`알 수 없는 자료 종류: ${unit}`);
  return found[1];
}

function parseHeader(line, file) {
  if (!line.startsWith('[') || !line.endsWith(']')) throw new Error(`${file}: 머리글이 [ ]로 감싸져 있지 않습니다.`);
  const fields = line.slice(1, -1).split(' | ').map((field) => field.trim());
  const url = fields.find((field) => /^https?:\/\//.test(field)) ?? null;
  const partField = fields.find((field) => /^부분 \d+\/\d+$/.test(field));
  return {
    title: fields[0],
    edition: fields[1] ?? '',
    sourceUrl: url,
    notes: fields.slice(2).filter((field) => field !== url && field !== partField),
  };
}

// Source title and the prefix to strip from a clause title to get its section.
const SOURCES = {
  law: { title: '화장품법', prefixes: ['화장품법 '] },
  enforcement_rule: { title: '화장품법 시행규칙', prefixes: ['화장품법 시행규칙 '] },
  substantiation_rule: { title: '화장품 표시·광고 실증에 관한 규정', prefixes: ['화장품 표시·광고 실증에 관한 규정(식약처 고시) '] },
  guideline: { title: '화장품 표시·광고 관리 지침', prefixes: ['화장품 표시·광고 관리 지침(민원인 안내서) ', '화장품 표시·광고 관리 지침 '] },
  case: { title: '화장품 광고 위반 행정처분 사례', prefixes: ['화장품 광고 위반 행정처분 사례 — ', '화장품 광고 위반 행정처분 통계 — '] },
};

// "[별표 1] 금지표현 — 화장품법 제13조 제1항 제1호(의약품 오인) 관련 / 구분: 피부 관련 표현" → "[별표 1] 의약품 오인-피부 관련 표현"
function sectionOf(kind, title) {
  let section = title;
  for (const prefix of SOURCES[kind].prefixes) {
    if (section.startsWith(prefix)) { section = section.slice(prefix.length); break; }
  }
  section = section.replace(/ — 원문 표를 행 단위로 옮겨 적음$/, '');
  const prohibited = section.match(/^\[별표 1\] 금지표현 — (.*) \/ 구분: (.+)$/);
  if (prohibited) {
    const topic = prohibited[1].match(/제\d호\(([^)·]+)/)?.[1] ?? '금지표현';
    return `[별표 1] ${topic}-${prohibited[2]}`;
  }
  return section.replace(/ — /g, ' ');
}

const isoDate = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const EFFECTIVE = /시행 (\d{4})\. (\d{1,2})\. (\d{1,2})\./;
const REVISED = /\((\d{4})\. (\d{1,2})\. (\d{1,2})\. 개정\)/;
const ACT = /(법률|총리령) 제\d+호/;

// When the clause took effect, and how that date is known:
// effective = 시행일 in its own header; act_effective = 시행일 of the same act number given in another header
// (별표 headers carry only the act number); revision = 지침 개정일 (no 시행일); case = not a rule; unknown.
function effectiveOf(kind, header, actDates) {
  if (kind === 'case') return { effectiveFrom: null, dateBasis: 'case' };
  const own = header.match(EFFECTIVE);
  if (own) return { effectiveFrom: isoDate(own[1], own[2], own[3]), dateBasis: 'effective' };
  const act = header.match(ACT)?.[0];
  if (act && actDates.has(act)) return { effectiveFrom: actDates.get(act), dateBasis: 'act_effective' };
  const revised = kind === 'guideline' ? header.match(REVISED) : null;
  if (revised) return { effectiveFrom: isoDate(revised[1], revised[2], revised[3]), dateBasis: 'revision' };
  return { effectiveFrom: null, dateBasis: 'unknown' };
}

const files = readdirSync(DATA).filter((name) => name.endsWith('.md') && name !== 'README.md').sort((a, b) => a.localeCompare(b, 'ko'));
if (files.length === 0) throw new Error('data/regulations에 .md 파일이 없습니다.');

const units = [];
const chunks = [];
const hash = createHash('sha256');
files.forEach((file, index) => {
  const unit = file.replace(/\.md$/, '');
  const unitId = `r${String(index + 1).padStart(3, '0')}`;
  const raw = readFileSync(join(DATA, file), 'utf8').replace(/\r\n/g, '\n').trim();
  hash.update(file).update('\0').update(raw).update('\0');
  const parts = raw.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  const chunkIds = [];
  parts.forEach((part, partIndex) => {
    const [headerLine, ...lines] = part.split('\n');
    const header = parseHeader(headerLine, file);
    const { aliases, legalBasis, refs, rest: body } = splitMeta(lines, file);
    const text = body.join('\n').trim();
    // Bound what is embedded (header, aliases, text); legal basis lines are not embedded.
    const embedded = headerLine.length + aliases.join(', ').length + text.length;
    if (embedded > MAX_PART_CHARS) throw new Error(`${file} 부분 ${partIndex + 1}: ${embedded}자 > ${MAX_PART_CHARS}자`);
    const id = `${unitId}-p${partIndex + 1}`;
    chunkIds.push(id);
    chunks.push({
      id, unitId, unit, kind: kindOf(unit), part: partIndex + 1, parts: parts.length,
      title: header.title, edition: header.edition, sourceUrl: header.sourceUrl, notes: header.notes,
      header: headerLine.slice(1, -1), text, aliases, legalBasis, refs,
    });
  });
  // Legal basis is written once per clause; every part of the clause carries it.
  const unitChunks = chunks.filter((chunk) => chunk.unitId === unitId);
  const unitBasis = [...new Set(unitChunks.flatMap((chunk) => chunk.legalBasis))];
  for (const chunk of unitChunks) chunk.legalBasis = unitBasis;
  units.push({ unitId, unit, kind: kindOf(unit), title: chunks.at(-1).title, chunkIds });
});

// 참조 lines name a clause file; resolve it to its unit id, and check every trigger word is regulation wording:
// found in the clause, its aliases or the clause it points to.
const unitIds = new Map(units.map((unit) => [unit.unit, unit.unitId]));
for (const chunk of chunks) {
  for (const ref of chunk.refs) {
    const target = unitIds.get(ref.unit);
    if (!target) throw new Error(`${chunk.unit}: 참조한 조항 ${ref.unit}이(가) 없습니다.`);
    if (target === chunk.unitId) throw new Error(`${chunk.unit}: 자기 자신을 참조할 수 없습니다.`);
    const targetText = chunks.filter((other) => other.unitId === target).map((other) => other.text).join('\n');
    const missing = ref.terms.filter((term) => !chunk.text.includes(term) && !chunk.aliases.includes(term) && !targetText.includes(term));
    if (missing.length > 0) throw new Error(`${chunk.unit}: 참조 단어 ${missing.join(', ')}이(가) 두 조항 본문과 검색어에 없습니다.`);
    ref.unitId = target;
  }
}

// Act number → 시행일, from every header that states both.
const actDates = new Map();
for (const chunk of chunks) {
  const act = chunk.header.match(ACT)?.[0];
  const date = chunk.header.match(EFFECTIVE);
  if (act && date) actDates.set(act, isoDate(date[1], date[2], date[3]));
}
for (const chunk of chunks) {
  chunk.sourceTitle = SOURCES[chunk.kind].title;
  chunk.section = sectionOf(chunk.kind, chunk.title);
  Object.assign(chunk, effectiveOf(chunk.kind, chunk.header, actDates), { effectiveTo: null });
}

const version = hash.digest('hex').slice(0, 16);
const source = `// 자동 생성 파일입니다. 직접 고치지 말고 data/regulations/*.md를 고친 뒤
// node scripts/build-regulation-corpus.mjs 를 실행하세요.
import type { RegulationChunk, RegulationUnit } from './types';

export const CORPUS_VERSION = ${JSON.stringify(version)};

export const REGULATION_UNITS: readonly RegulationUnit[] = ${JSON.stringify(units, null, 2)};

export const REGULATION_CHUNKS: readonly RegulationChunk[] = ${JSON.stringify(chunks, null, 2)};
`;

if (process.argv.includes('--check')) {
  const current = readFileSync(OUT, 'utf8');
  if (current !== source) {
    console.error('corpus.generated.ts가 data/regulations와 다릅니다. node scripts/build-regulation-corpus.mjs 를 실행하세요.');
    process.exit(1);
  }
  console.log(`corpus OK: ${units.length} units, ${chunks.length} chunks, version ${version}`);
} else {
  writeFileSync(OUT, source);
  console.log(`wrote ${units.length} units, ${chunks.length} chunks, version ${version}`);
}
