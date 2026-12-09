# 공통 요청·응답 예시

`search_regulations_batch` MCP 도구의 입력과 `structuredContent` 예시입니다. 응답 예시는 staging에서 실제로 호출한 결과(2026-12-09, 의미+키워드 검색)입니다.

- [일괄 규정 검색 요청](regulation-search-batch-request.example.json)
- [일괄 규정 검색 응답](regulation-search-batch-response.example.json)

`product` 규칙은 cosmetics-ad-review `src/shared/contracts/types.ts`와 같습니다(`types.ts`에 옮겨 둠).
- `type`: `PRODUCT_TYPES` 중 하나
- `functional_types`: `FUNCTIONAL_TYPES` 1개 이상, 중복 불가, `non_functional`은 단독으로만
- `name`: 공백만 있는 값 불가

`product`는 검색 순위에 쓰지 않고 응답에 그대로 돌려줍니다. 제품 유형·기능성에 따른 판정은 에이전트가 합니다.
