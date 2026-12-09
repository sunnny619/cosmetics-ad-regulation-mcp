# 규정 검색 (`src/regulation/`)

| 파일 | 하는 일 |
| --- | --- |
| `corpus.generated.ts` | `npm run corpus:build`가 `data/regulations/*.md`로 만듭니다. 직접 고치지 않습니다 |
| `semantic.ts` | bge-m3 임베딩, 코퍼스·질의 캐시, 정확 코사인 점수, 질의 일괄 임베딩(`prefetchQueryEmbeddings`) |
| `keyword.ts` | 한글 2글자 단위 BM25 |
| `search.ts` | 의미+키워드 RRF 결합, `search_regulations`·`get_regulation` |
| `batch.ts` | `search_regulations_batch`: 주장 여러 개 일괄 검색, 적용 시점 주의, 출력 길이 제한 |

## 코퍼스 필드 (생성 단계에서 머리글로 채움)

| 필드 | 값 |
| --- | --- |
| `sourceTitle` | 화장품법 · 화장품법 시행규칙 · 화장품 표시·광고 실증에 관한 규정 · 화장품 표시·광고 관리 지침 · 화장품 광고 위반 행정처분 사례 |
| `section` | 제목에서 자료명을 뗀 것. 예: `제14조(표시ㆍ광고 내용의 실증 등)`, `[별표 1] 의약품 오인-피부 관련 표현` |
| `effectiveFrom`, `dateBasis` | 아래 표 |
| `effectiveTo` | 확인한 종료일이 없어 모두 `null` |
| `aliases` | `검색어:` 줄. 검색에만 씀 |
| `legalBasis` | `근거:` 줄. `search_regulations` 출력에만 씀 |

| 자료 | `effectiveFrom` | `dateBasis` | 일괄 검색 `limitations` |
| --- | --- | --- | --- |
| 화장품법, 시행규칙 조문 | 머리글의 "시행 2026. 11. 27." → `2026-11-27` | `effective` | — |
| 시행규칙 별표 5·7 | 머리글에 시행일이 없어 같은 총리령 제2176호의 시행일 | `act_effective` | 별표별 시행일은 부칙 확인 필요 |
| 실증 고시 | "시행 2027. 11. 11." → `2027-11-11` | `effective` | 호출일보다 뒤면 "아직 시행 전" |
| 관리 지침 | 개정일 "(2026. 11. 30. 개정)" → `2026-11-30` | `revision` | "시행일이 아닌 개정일 기준" |
| 처분 사례 | `null` | `case` | "처분 사례는 규정이 아님, 조문은 처분 당시 번호(옛 사목·바목·아목 = 현행 아목·사목·자목)" |
| 그 밖 | `null` | `unknown` | "적용 시점 미확인: <chunk_id>" |

## `search_regulations_batch`

입력: `product`(위 규칙), `claim_texts`(1~10개, 각 1~300자, 공백만 있는 값 거부), `top_k`(선택, 주장당 1~5, 기본 3). 정의되지 않은 필드는 거부합니다.

동작
1. Workers AI가 있으면 `claim_texts` 전체를 **한 번의 `AI.run`**으로 임베딩해 질의 캐시에 넣습니다. 이미 캐시에 있는 문구는 빼고 보냅니다.
2. 주장마다 `searchRegulations`(의미+키워드 RRF)를 부릅니다. 임베딩은 캐시에서 꺼내므로 추가 호출이 없습니다.
3. 일괄 임베딩이 실패하면 주장마다 다시 시도하지 않고 모두 키워드로 검색합니다.
4. 주장 하나의 검색이 예외로 실패하면 그 주장만 `status: "error"`, `errors: [{ code: "SEARCH_FAILED", … }]`이고 나머지는 계속합니다.
5. 키워드만 쓴 경우에도 `status`는 `ok`(또는 `no_results`)이고, `limitations` 맨 앞에 `키워드 검색만 사용: <이유>`가 붙습니다.
6. 결과 `text`는 규정 원문 발췌로 최대 400자이고, 잘리면 끝이 `…`입니다. 원문 전체는 `get_regulation(chunk_id)`.
7. 모델에게 주는 텍스트는 5,500자 이하입니다. 넘으면 결과가 가장 많은 주장(같으면 뒤쪽 주장)의 최하위 결과부터 하나씩 빼고, 그 주장의 `limitations`에 뺀 건수를 적습니다. `structuredContent`도 같이 줄여 둘이 일치합니다. 여러 주장에 같은 주의가 붙으면 텍스트에는 `※n`으로 한 번만 적습니다.
8. 주장 문구는 로그에 남기지 않습니다. 로그에는 `REGULATION_BATCH_EMBEDDING_FAILED`, `REGULATION_BATCH_CLAIM_FAILED` 같은 코드만 남습니다.

예시: [요청](../shared/contracts/regulation-search-batch-request.example.json), [응답](../shared/contracts/regulation-search-batch-response.example.json)

```json
{
  "product": { "name": "○○ 진정 크림", "type": "skin_care", "functional_types": ["non_functional"] },
  "claim_texts": ["흉터 자국이 깨끗하게 사라져요", "피부과 전문의가 추천한 크림", "4주 사용 후 주름 30% 감소"],
  "top_k": 2
}
```

```json
{
  "product": { "name": "○○ 진정 크림", "type": "skin_care", "functional_types": ["non_functional"] },
  "corpus_version": "5ee77de1f734dffa",
  "claims": [
    {
      "claim_text": "흉터 자국이 깨끗하게 사라져요",
      "status": "ok",
      "results": [
        {
          "chunk_id": "r025-p1",
          "text": "· 임신선, 튼살 — 비고: … (최대 400자)…",
          "source_title": "화장품 표시·광고 관리 지침",
          "section": "[별표 1] 의약품 오인-피부 관련 표현",
          "source_url": "https://www.mfds.go.kr/brd/m_1060/view.do?seq=16018",
          "effective_from": "2026-11-30",
          "effective_to": null
        }
      ],
      "limitations": ["지침의 effective_from은 시행일이 아닌 개정일 기준입니다."],
      "errors": []
    }
  ]
}
```
