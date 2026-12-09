# 공통 요청·응답 예시

`search_regulations`(주장 1개)와 `search_regulations_batch`(주장 여러 개)의 입력과 `structuredContent` 예시입니다. 두 도구는 출력 형식이 같고, 입력은 `claim_text`와 `claim_texts`만 다릅니다. 응답 예시는 staging에서 실제로 호출한 결과(2026-12-09, 의미+키워드 검색)입니다.

- [단건 검색 요청](regulation-search-request.example.json) → [응답](regulation-search-response.example.json)
- [일괄 검색 요청](regulation-search-batch-request.example.json) → [응답](regulation-search-batch-response.example.json)

필드 설명은 [`src/regulation/README.md`](../../regulation/README.md)에 있습니다.

`product` 규칙은 cosmetics-ad-review `src/shared/contracts/types.ts`와 같습니다(`types.ts`에 옮겨 둠).
- `type`: `PRODUCT_TYPES` 중 하나
- `functional_types`: `FUNCTIONAL_TYPES` 1개 이상, 중복 불가, `non_functional`은 단독으로만
- `name`: 공백만 있는 값 불가

`product`는 검색 순위에 쓰지 않고 응답에 그대로 돌려줍니다. 제품 유형·기능성에 따른 판정은 에이전트가 합니다.
