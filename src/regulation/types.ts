export const REGULATION_KINDS = ['law', 'enforcement_rule', 'substantiation_rule', 'guideline', 'case'] as const;
export type RegulationKind = (typeof REGULATION_KINDS)[number];

export const REGULATION_KIND_LABELS: Record<RegulationKind, string> = {
  law: '화장품법',
  enforcement_rule: '화장품법 시행규칙',
  substantiation_rule: '표시·광고 실증에 관한 규정',
  guideline: '표시·광고 관리 지침',
  case: '행정처분 사례',
};

/** One clause file (data/regulations/<unit>.md). */
export interface RegulationUnit {
  unitId: string;
  unit: string;
  kind: RegulationKind;
  title: string;
  chunkIds: string[];
}

/** A pointer from one clause to a related one, e.g. 기능성 오인 → 의약품 오인(기미·주근깨). Not searched. */
export interface RegulationRef {
  terms: string[];
  unit: string;
  unitId: string;
  note: string;
}

/** One paragraph of a clause file; the unit of embedding and retrieval. */
export interface RegulationChunk {
  id: string;
  unitId: string;
  unit: string;
  kind: RegulationKind;
  part: number;
  parts: number;
  title: string;
  edition: string;
  sourceUrl: string | null;
  notes: string[];
  header: string;
  text: string;
  /** Everyday words for the clause ("검색어:" line); searched but not shown. */
  aliases: string[];
  /** Provisions and sanctions that may apply if the expression is used ("근거:" lines); shown, not searched. */
  legalBasis: string[];
  /** Related clauses ("참조:" lines): shown when the claim has one of the terms and the clause is not in the results. */
  refs: RegulationRef[];
  /** e.g. 화장품 표시·광고 관리 지침 */
  sourceTitle: string;
  /** e.g. 제14조(표시ㆍ광고 내용의 실증 등), [별표 1] 의약품 오인-피부 관련 표현 */
  section: string;
  /** YYYY-MM-DD; how it is known is in dateBasis. */
  effectiveFrom: string | null;
  /** YYYY-MM-DD; null while no end date is confirmed. */
  effectiveTo: string | null;
  dateBasis: DateBasis;
}

/**
 * effective: 시행일 in the clause header. act_effective: 시행일 of the same act (별표 headers name only the act).
 * revision: 지침 개정일, no 시행일. case: a disposition, not a rule. unknown: no date found.
 */
export type DateBasis = 'effective' | 'act_effective' | 'revision' | 'case' | 'unknown';
