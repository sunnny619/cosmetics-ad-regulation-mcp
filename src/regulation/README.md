# 규정 검색 (`src/regulation/`)

| 파일 | 하는 일 |
| --- | --- |
| `corpus.generated.ts` | `npm run corpus:build`가 `data/regulations/*.md`로 만듭니다. 직접 고치지 않습니다 |
| `semantic.ts` | bge-m3 임베딩, 코퍼스·질의 캐시, 정확 코사인 점수, 질의 일괄 임베딩(`prefetchQueryEmbeddings`) |
| `keyword.ts` | 한글 2글자 단위 BM25 |
| `search.ts` | 주장 하나의 의미+키워드 RRF 검색(`searchRegulations`), `get_regulation` |
| `claims.ts` | 두 검색 도구의 공통 계약: 주장 여러 개 검색(개수 제한 없음), 질의 일괄 임베딩, 적용 시점 주의 |

## 코퍼스 필드 (생성 단계에서 머리글로 채움)

| 필드 | 값 |
| --- | --- |
| `sourceTitle` | 화장품법 · 화장품법 시행규칙 · 화장품 표시·광고 실증에 관한 규정 · 화장품 표시·광고 관리 지침 · 화장품 광고 위반 행정처분 사례 |
| `section` | 제목에서 자료명을 뗀 것. 예: `제14조(표시ㆍ광고 내용의 실증 등)`, `[별표 1] 의약품 오인-피부 관련 표현` |
| `effectiveFrom`, `dateBasis` | 아래 표 |
| `effectiveTo` | 확인한 종료일이 없어 모두 `null` |
| `aliases` | `검색어:` 줄. 검색에만 씀 |
| `legalBasis` | `근거:` 줄. 결과의 `legal_basis`로 나가고 검색에는 쓰지 않음 |
| `refs` | `참조:` 줄. 관련 조항(파일명 → `unitId`)과 설명. 문구에 참조 단어가 있으면 텍스트에 `참조 →` 줄로 나감(같은 단어 묶음은 한 줄, 결과에 없는 조항을 가리키는 것 우선, 이미 결과에 있으면 `(결과 n-m)`). 검색에는 쓰지 않음 |

| 자료 | `effectiveFrom` | `dateBasis` | 일괄 검색 `limitations` |
| --- | --- | --- | --- |
| 화장품법, 시행규칙 조문 | 머리글의 "시행 2026. 11. 27." → `2026-11-27` | `effective` | — |
| 시행규칙 별표 5·7 | 머리글에 시행일이 없어 같은 총리령 제2176호의 시행일 | `act_effective` | 별표별 시행일은 부칙 확인 필요 |
| 실증 고시 | "시행 2027. 11. 11." → `2027-11-11` | `effective` | 호출일보다 뒤면 "아직 시행 전" |
| 관리 지침 | 개정일 "(2026. 11. 30. 개정)" → `2026-11-30` | `revision` | "시행일이 아닌 개정일 기준" |
| 처분 사례 | `null` | `case` | "처분 사례는 규정이 아님, 조문은 처분 당시 번호(옛 사목·바목·아목 = 현행 아목·사목·자목)" |
| 그 밖 | `null` | `unknown` | "적용 시점 미확인: <chunk_id>" |

## 검색 도구: `search_regulations`·`search_regulations_batch` (공통 계약)

두 도구는 같은 검색(주장마다 bge-m3 의미 검색 + BM25 키워드 검색, RRF 결합)을 하고, **입력 옵션과 출력 형식이 같습니다.** 다른 점은 주장을 하나(`claim_text`)로 받느냐 배열(`claim_texts`)로 받느냐뿐입니다. 주장 하나를 `search_regulations`로 보내면 `claim_texts`에 그 하나만 넣어 `search_regulations_batch`를 부른 것과 결과가 같습니다(테스트로 확인).

### 입력

| 필드 | `search_regulations` | `search_regulations_batch` |
| --- | --- | --- |
| 주장 | `claim_text`: 1~300자 문자열 | `claim_texts`: 1개 이상 배열(상한 없음), 각 1~300자 |
| `product` | 필수. `name`, `type`(`PRODUCT_TYPES`), `functional_types`(`FUNCTIONAL_TYPES` 1개 이상, 중복 불가, `non_functional`은 단독) | 같음 |
| `kinds` | 선택. `law`·`enforcement_rule`·`substantiation_rule`·`guideline`·`case` | 같음(모든 주장에 적용) |
| `top_k` | 선택. 주장당 1~5, 기본 3 | 같음 |
| `include_details` | 선택. `true`면 구조화 출력에 아래 전체 필드를 담음(평가·점검용). 에이전트는 쓰지 않음 | 같음 |

공백만 있는 주장과 정의되지 않은 필드는 거부합니다. `product`는 검색 순위에 쓰지 않고 그대로 돌려줍니다. 제품 유형·기능성에 따른 판정은 에이전트가 합니다.

### 출력 (`structuredContent`)

기본 출력은 주장마다 `claim_text`, `status`, `mode`, `results[{chunk_id, kind}]`, `errors`만 담습니다. 아래는 `include_details: true`일 때의 전체 형식입니다.

```json
{
  "product": { "name": "○○ 진정 크림", "type": "skin_care", "functional_types": ["non_functional"] },
  "corpus_version": "5ee77de1f734dffa",
  "claims": [
    {
      "claim_text": "흉터 자국이 깨끗하게 사라져요",
      "status": "ok",
      "mode": "hybrid",
      "results": [
        {
          "chunk_id": "r025-p1",
          "kind": "guideline",
          "text": "· 임신선, 튼살 — 비고: … (최대 400자, 잘리면 끝이 …)",
          "source_title": "화장품 표시·광고 관리 지침",
          "section": "[별표 1] 의약품 오인-피부 관련 표현",
          "source_url": "https://www.mfds.go.kr/brd/m_1060/view.do?seq=16018",
          "effective_from": "2026-11-30",
          "effective_to": null,
          "legal_basis": [
            "화장품법 제13조제1항제1호(의약품 오인) · 시행규칙 별표 5 제2호가목 → 처분: 시행규칙 별표 7 제2호더목1) 광고업무정지 1차 3개월·2차 6개월·3차 9개월(표시 위반은 판매업무정지)",
            "벌칙: 화장품법 제37조제1항 — 제13조 위반 시 1년 이하의 징역 또는 1천만원 이하의 벌금"
          ],
          "matched_by": ["vector", "keyword"],
          "vector_score": 0.62
        }
      ],
      "limitations": ["지침의 effective_from은 시행일이 아닌 개정일 기준입니다."],
      "errors": []
    }
  ]
}
```

| 필드 | 뜻 |
| --- | --- |
| `claims[]` | 입력 순서 그대로 |
| `status` | `ok` 결과 있음 · `no_results` 검색은 됐지만 결과 없음 · `error` 그 주장만 실패(`errors`에 `SEARCH_FAILED`) |
| `mode` | `hybrid` 의미+키워드 · `keyword_only` 의미 검색을 못 씀(`limitations` 맨 앞에 `키워드 검색만 사용: <이유>`, `status`는 그대로 `ok`) · `error`일 때 `null` |
| `chunk_id` | `get_regulation`에 넣으면 조항 원문 전체 |
| `text` | 규정 원문 발췌, 최대 400자 |
| `legal_basis` | 위반 시 적용될 수 있는 법 조항 → 시행규칙 별표 5 목 → 별표 7 처분 → 제37조 벌칙. 정의·통계 같은 조항은 빈 배열. 참고 근거이며 판정이 아님 |
| `matched_by`, `vector_score` | 어느 검색이 찾았는지, 의미 검색 코사인 유사도(키워드만이면 `null`) |
| `effective_from`, `effective_to` | 위 "코퍼스 필드" 표 참고 |

### 동작
1. Workers AI가 있으면 주장을 **50개씩 한 번의 `AI.run`**으로 임베딩해 질의 캐시에 넣고(캐시에 있는 문구는 뺌), 그 50개를 검색한 뒤 다음 50개로 넘어갑니다. 주장이 많아도 모델의 한 번 입력 한도를 넘지 않습니다.
2. 일괄 임베딩이 실패하면 주장마다 다시 시도하지 않고 모두 키워드로 검색합니다.
3. 주장 하나가 예외로 실패해도 나머지는 계속합니다.
4. 에이전트가 읽는 `content[0].text`는 짧게 만들되 모든 주장을 담습니다. 결과마다 조항 중 **문구와 겹치는 항목만** 발췌하고(희귀한 단어일수록 가중, 같은 줄의 제목·비고 포함, 최대 220자), 겹치는 항목이 없는 조항은 발췌를 붙이지 않습니다. 앞 주장에서 나온 조항은 `발췌는 n-m 참고`로 가리킵니다. 근거 조문과 주의(`※n`)는 **주장보다 앞에** 한 번 적고 `근거 A`처럼 문자로 가리킵니다. 그래서 텍스트가 잘려도 끝쪽 주장만 빠집니다. 상한(`MCP_TEXT_LIMIT`, 기본 18,000자)을 넘으면 발췌 120자 → 발췌 생략 → 반복 조항 한 줄 → 주장당 1위만 순서로 줄이고 그 사실을 적습니다. 문구 10개·결과 3건이 약 8,000~9,000자입니다.
5. 주장 문구는 로그에 남기지 않습니다(`REGULATION_QUERY_EMBEDDING_FAILED`, `REGULATION_CLAIM_SEARCH_FAILED` 같은 코드만).

예시(staging 실제 응답, `include_details: true`를 쓰기 전 형식이라 구조화 출력은 상세 형식과 같고 텍스트 형식은 예전 것): [단건 요청](../shared/contracts/regulation-search-request.example.json) → [응답](../shared/contracts/regulation-search-response.example.json), [일괄 요청](../shared/contracts/regulation-search-batch-request.example.json) → [응답](../shared/contracts/regulation-search-batch-response.example.json)
