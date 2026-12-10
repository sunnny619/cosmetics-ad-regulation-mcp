# cosmetics-ad-regulation-mcp

화장품 광고 문구와 관련된 규정 조항을 찾는 **의미 검색 MCP 서버**입니다. Cloudflare Workers에서 돌아가며, 화장품 광고 검토 에이전트의 규정 검토 카드(A2)가 사용합니다.

- 자료: 화장품법, 시행규칙(별표 5·7), 표시·광고 실증에 관한 규정, 표시·광고 관리 지침(별표 1·2), 행정처분 사례. 조항 49개를 조각 56개로 나눴습니다(`data/regulations/`, 출처와 검증 내용은 그 폴더의 README).
- 검색: Workers AI `@cf/baai/bge-m3` 임베딩으로 의미 검색을 하고, 한글 두 글자 단위 BM25 키워드 검색과 RRF로 합칩니다.
- 결과는 근거가 되는 원문입니다. 적법한지 판정하지 않습니다.

## MCP 도구

엔드포인트는 `POST /mcp`(Streamable HTTP, stateless)이고, `Authorization: Bearer <MCP_API_KEY>` 헤더가 필요합니다.

| 도구 | 입력 | 출력 |
| --- | --- | --- |
| `search_regulations` | `claim_text`(1~300자), `product`, `kinds`(선택), `top_k`(선택, 1~5, 기본 3), `include_details`(선택, 평가용) | `{ product, corpus_version, claims: [1개] }` |
| `search_regulations_batch` | `claim_texts`(1개 이상, 상한 없음), 나머지는 위와 같음 | `{ product, corpus_version, claims: [입력 순서대로] }` |
| `get_regulation` | `id`(`r012` 또는 `r012-p2`) | 조항 원문 전체와 출처 |
| `echo` | `text` | 연결 확인용 |

두 검색 도구는 **같은 검색과 같은 출력 형식**을 씁니다.

**텍스트(`content`, 에이전트가 읽는 부분)**: 에이전트 빌더는 긴 도구 응답을 자릅니다(Be My Agent 기본 약 6,000자, 하네스 설정 시 `tool_result_max_chars`). 그래서 짧게 만들되 모든 주장을 담습니다.
- 주장마다 `[번호] 문구 — 결과 수`, 결과마다 `번호 조각id 자료종류 · 조항 · 근거 A`
- 발췌는 조항 전체가 아니라 **문구와 겹치는 항목만**(같은 줄의 제목·비고 포함, 최대 220자). 겹치는 항목이 없는 조항은 발췌 없이 조항 이름과 근거만 적습니다. 앞 주장에서 나온 조항은 `발췌는 1-2 참고`로 가리킵니다.
- `legal_basis`(위반 시 적용될 수 있는 법 조항 → 시행규칙 별표 5 목 → 별표 7 처분 기준 → 제37조 벌칙)는 **주장보다 앞에** 한 번만 적고 `A`, `B`… 문자로 가리킵니다.
- 적용 시점 주의(지침은 개정일 기준, 실증 고시는 시행 전, 처분 사례 조문은 처분 당시 번호)도 `※` 번호로 앞에 한 번 적습니다. 그래서 빌더가 텍스트를 잘라도 끝쪽 주장만 빠지고, 이미 나온 문자·※는 뜻을 잃지 않습니다. 빠진 주장은 다시 검색하면 됩니다.
- 그래도 상한(`MCP_TEXT_LIMIT`, 기본 18,000자)을 넘으면 발췌 축소 → 발췌 생략 → 반복 조항 한 줄 → 주장당 1위만, 순서로 줄이고 그 사실을 적습니다. 주장은 빠지지 않습니다.
- 문구 10개·결과 3건 기준 약 8,000~9,000자입니다.

**구조화(`structuredContent`)**: 기본은 주장마다 `claim_text`, `status`(`ok`·`no_results`·`error`), `mode`(`hybrid`·`keyword_only`), `results[{chunk_id, kind}]`, `errors`만 담습니다. `include_details: true`를 주면 결과마다 발췌(최대 400자)·자료명·조항·출처·적용 시점·`legal_basis`·`matched_by`·`vector_score`와 `limitations`까지 모두 담습니다. 평가 스크립트(`npm run eval`, `scripts/eval-cases.mjs`)가 이 옵션을 씁니다.

결과는 근거일 뿐 위반 판정이 아닙니다. 판정은 A2 에이전트가 광고 맥락을 보고 합니다. 필드 설명과 예시는 [`src/regulation/README.md`](src/regulation/README.md)에 있습니다.

`GET /health`는 인증 없이 코퍼스 판본, 조각 수, 의미 검색 연결 여부를 돌려줍니다.

## 검색 구조

```
query ─┬─ bge-m3 임베딩(캐시) ── 56개 조각(머리글+검색어+본문)과 정확 코사인 비교 ── 0.4 미만 제외 ── 상위 20 ─┐
       └─ BM25(한글 2글자 단위, 머리글+검색어+본문) ───────────────────────────────────────────── 상위 20 ─┴─ RRF(k=60) ─ kinds 필터 ─ top_k
```

조각이 56개뿐이므로 외부 벡터 DB(Vectorize)를 쓰지 않고 Worker 메모리에서 모든 조각과 비교합니다. 처음 인수인계받은 패치의 Vectorize 설계와 비교하면 다음과 같습니다.

| | Vectorize 설계(패치) | 이 서버 |
| --- | --- | --- |
| 정확도 | 근사 최근접 검색 | **정확(전수) 비교**. 점수가 모든 조각에 대해 나옵니다 |
| 준비 작업 | 인덱스 생성(계정 소유자), `ADMIN_API_KEY`, 배포 후 재색인 | **없음**. `AI` 바인딩만 있으면 됩니다 |
| 조항 수정 후 | 재색인을 잊으면 옛 id가 남음 | 배포하면 끝. 임베딩이 코퍼스와 어긋날 수 없습니다 |
| 반영 지연 | 재색인 후 몇 초 | 없음 |
| 비용 | 질의 1회 임베딩 + Vectorize 조회 | 질의 1회 임베딩. 새 isolate가 뜰 때만 코퍼스 임베딩(16개씩 4회 병렬) |

추가 최적화:
- **조항별 검색어(별칭)**: 조항 파일마다 `검색어:` 줄에 일상어를 적습니다(예: 벌칙 → 형벌·처벌·징역·벌금, 피부 관련 금지표현 → 디톡스·노폐물·흉터). 의미 검색과 키워드 검색에 모두 들어가고 출력에는 나오지 않습니다. 품질 개선 효과가 가장 컸습니다(아래 표).
- **관련 조항 참조**: `참조: 기미 · 주근깨 → <조항 파일명> | 설명` 줄은 검색에 쓰지 않고 출력에만 씁니다. 문구에 그 단어가 있으면 결과 텍스트에 `참조 → rNNN …: 설명`을 붙입니다. 같은 단어 묶음의 참조는 문구당 한 줄이며, 결과에 없는 조항을 가리키는 것을 우선하고, 가리킨 조항이 이미 결과에 있으면 `참조 → rNNN (결과 n-m): 설명`으로 적습니다. 기미·주근깨처럼 한 표현이 기능성 오인(별표 1)과 의약품 오인(별표 1, 단 별표 2 1.은 예외)에 함께 걸리는 경우, 상위 결과에 한쪽만 나와도 나머지 쪽을 놓치지 않고, 두 조항이 모두 나와도 예외 조건(심사(보고) 제품만)을 한 문장으로 보이게 하려는 것입니다. 참조 단어는 두 조항의 원문이나 검색어에 있어야 하며 빌드가 이를 검사합니다.
- **코퍼스 임베딩 캐시**: isolate마다 한 번만 만들고, 동시에 들어온 첫 요청들은 같은 작업을 기다립니다. 실패하면 캐시하지 않고 다음 요청에서 다시 시도합니다. `/mcp` 요청이 오면 `waitUntil`로 미리 만들기 시작합니다.
- **질의 임베딩 LRU 캐시(256개)**: 같은 광고 문구를 다시 검색하면 Workers AI를 호출하지 않습니다. 공백과 유니코드 표기(NFKC)를 정규화한 뒤 캐시합니다.
- **의미·키워드 병렬 처리**: 코퍼스 임베딩과 질의 임베딩을 동시에 요청합니다.

조각이 수천 개 이상으로 늘면 Vectorize로 옮기는 편이 낫습니다. `src/regulation/semantic.ts`의 `semanticScores`만 바꾸면 됩니다.

## 개발

Node 22 이상이 필요합니다(`.nvmrc`).

```bash
npm ci
npm run check          # corpus:check → typecheck → 테스트 → 모든 환경 dry-run 빌드
cp .env.example .dev.vars   # MCP_API_KEY 채우기
npm run dev            # http://localhost:8787 (AI 바인딩 없음 → keyword_only)
npm run dev:semantic   # staging 설정으로 실행. Workers AI를 쓰므로 `npx wrangler login`과 .dev.vars.staging 필요
```

로컬 설정(`wrangler.jsonc` 최상위)에는 일부러 `ai` 바인딩을 넣지 않았습니다. 넣으면 vitest가 Cloudflare 인증을 요구합니다. 테스트는 가짜 AI로 의미 검색 순위, 캐시, 실패 시 대체 동작을 확인합니다.

## 플랫폼 배포 (MCP Server 배포 → Git 소스 빌드)

공모전 플랫폼 안에 호스팅할 때는 이 방식을 씁니다. 저장소의 `Dockerfile`이 TypeScript를 Node 서버 파일 하나(`dist/server.mjs`)로 묶어 실행합니다. 같은 MCP 도구와 같은 검색 코드를 쓰고, 임베딩 연결만 다릅니다.

| 입력칸 | 값 |
| --- | --- |
| 유형 | Git 소스 빌드 |
| Git URL | `https://github.com/sunnny619/cosmetics-ad-regulation-mcp` |
| 브랜치/ref | `main` |
| Dockerfile 경로 | `Dockerfile` |
| 저장소 인증 토큰(PAT) | 공개 저장소면 비움 |
| 컨테이너 포트 | `8000` (8080은 플랫폼이 예약) |

환경 변수(추가 옵션에서 설정):

| 이름 | 필수 | 내용 |
| --- | --- | --- |
| `MCP_API_KEY` | `MCP_AUTH_MODE` 미설정 시 예 | `/mcp` Bearer 키(32~512자). 없으면 `/mcp`가 503을 돌려줍니다 |
| `MCP_AUTH_MODE` | 아니오 | `platform`(소문자 정확히)이면 플랫폼 게이트웨이가 인증한다고 보고 서버 자체의 Bearer 키·Origin 검사를 건너뜁니다. 게이트웨이를 거치지 않고 컨테이너에 직접 닿을 수 있는 환경에서는 쓰지 마세요. 다른 값이거나 없으면 키 검사를 유지합니다 |
| `CLOUDFLARE_ACCOUNT_ID` | 의미 검색 시 | Cloudflare 계정 id(32자) |
| `CLOUDFLARE_AI_API_TOKEN` | 의미 검색 시 | **시크릿**으로 넣습니다. Workers AI **Read와 Edit** 권한 토큰(Cloudflare 콘솔의 "Workers AI API Token" 템플릿). 두 값이 있으면 Workers AI REST API로 bge-m3 의미 검색을 하고, 없거나 형식이 틀리거나 호출이 실패하면 키워드 검색만 합니다(`mode: keyword_only`). 이 경우에도 서버는 정상으로 뜹니다 |
| `MCP_TEXT_LIMIT` | 아니오 | 검색 결과 텍스트 상한(기본 18,000자, 1,000~1,000,000). 하네스 없이 도구 응답을 약 6,000자로 자르는 빌더라면 `5800` 정도로 낮춥니다. 잘못된 값이면 기본값을 씁니다. Cloudflare Worker는 `wrangler.jsonc`의 `vars`로 넣습니다 |
| `MCP_PORT` | 아니오 | 기본 8000. `PORT`보다 우선해서, 플랫폼이 `PORT=8080`을 넣어도 8000을 유지합니다 |

- 컨테이너는 `0.0.0.0:$MCP_PORT`(기본 8000)에서 `POST /mcp`와 `GET /health`를 엽니다. 시작 로그에 `auth`(`platform_gateway` / `bearer_key` / `missing_key_requests_rejected`)와 `semantic` 상태가 찍히며 비밀값은 남기지 않습니다.
- 의미 검색은 컨테이너에서 `api.cloudflare.com`으로 나가는 연결이 필요합니다(문장을 벡터로 바꾸는 호출만 나가고, 규정 데이터와 순위 계산은 컨테이너 안에 있습니다). 플랫폼이 외부 연결을 막으면 키워드 검색으로 동작합니다.
- 호출이 한 번 실패하면 60초 동안은 바로 키워드 검색으로 넘어가 매 요청이 타임아웃을 기다리지 않습니다. 시작할 때 코퍼스 임베딩이 실패하면 5초·15초·30초 뒤, 그다음엔 60초마다 다시 시도합니다.
- 상태 확인: `GET /health`의 `semantic.state`가 `ready`면 의미 검색이 동작 중입니다. `off`(설정 없음), `starting`, `unavailable` 중 하나이며, 이유는 `semantic.last_error`(`INVALID_CREDENTIALS`, `WORKERS_AI_REST_401`/`403`, `NETWORK`, `TIMEOUT`)에 나옵니다. 시작 로그의 `semantic_ready`/`semantic_unavailable`도 같은 내용입니다. 검색 결과마다 `mode`(`hybrid`/`keyword_only`)도 나옵니다.
- 로컬에서 같은 방식으로 실행: `npm run build:node && MCP_AUTH_MODE=platform CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_AI_API_TOKEN=… npm start` → `curl localhost:8000/health`

## Cloudflare Worker 배포

1. GitHub → Settings → Environments → `staging`(그리고 `production`)
   - variable `CLOUDFLARE_ACCOUNT_ID`
   - secret `CLOUDFLARE_API_TOKEN`: Workers 스크립트 편집 권한과 Workers AI 권한이 있어야 합니다
   - secret `MCP_API_KEY`: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
2. Actions → **Deploy Cloudflare Worker** → 환경 선택. production은 `main` 브랜치에서만 배포됩니다.

로컬에서 직접 배포하려면 `npx wrangler login`, `npx wrangler secret put MCP_API_KEY --env staging`, `npm run deploy:staging` 순서로 실행합니다.

## 품질 측정과 기준값 조정

`evals/dev/regulation-search/queries.json`에는 개발용 질의 21개가 있습니다. 직접 만든 질의이므로 최종 평가에는 쓰지 않습니다. 아래 표의 개발용 수치는 q21(주근깨, 2026-12-10 추가) 전 20개로 잰 값입니다.

```bash
read -rs MCP_API_KEY; export MCP_API_KEY
MCP_URL=https://<worker 주소>/mcp npm run eval     # --top-k 8, --json 옵션 가능
```

| 측정 | 방식 | hit@1 | hit@3 | hit@5 | MRR |
| --- | --- | --- | --- | --- | --- |
`--set holdout`을 주면 검증용 질의 25개(`evals/holdout/`)로 측정합니다. 개선 방법은 개발용 질의로만 고르고, 검증용 질의는 결과 확인에만 씁니다.

| 측정 (2026-12-09) | 방식 | 개발용 hit@1 / @3 / @5, MRR | 검증용 hit@1 / @3 / @5, MRR |
| --- | --- | --- | --- |
| 로컬 `wrangler dev` | 키워드만 | 14/20 · 17 · 17, 0.758 | — |
| staging | 의미+키워드 | 15/20 · 16 · 18, 0.797 | 15/25 · 19 · 22, 0.701 |
| staging | 항목별 벡터(최고점) | 14/20 · 18 · 18, 0.800 | 13/25 · 20 · 21, 0.657 |
| staging | **의미+키워드+검색어(현재)** | **18/20 · 20 · 20, 0.950** | **20/25 · 24 · 24, 0.873** |

- 항목별 벡터는 표 형식 조항의 금지표현 항목("· 아토피 · 건선 …")을 하나씩 임베딩하는 방식입니다. 최고점만 쓰면 오히려 나빠졌습니다. 30% 혼합은 소폭 나아졌지만, 검색어를 넣은 뒤에는 효과가 없어 제거했습니다.
- **주의**: 검증용 질의와 검색어를 같은 사람(작업자)이 연달아 썼기 때문에 검증용 수치는 실제보다 좋게 나왔을 수 있습니다. 실제 성능은 다른 사람이 만든 질의나 실제 광고 문구로 다시 측정해야 합니다.
- 정답 조각과 오답 조각의 bge-m3 점수 분포가 거의 겹칩니다(정답 0.37~0.64, 오답 0.33~0.65). 그래서 `VECTOR_MIN_SCORE`(0.4)를 바꿔도 품질은 거의 달라지지 않습니다.
- 첫 요청(코퍼스 임베딩 포함)은 약 2.2초, 이후 요청은 약 0.7초 걸렸습니다.

## 조항을 고칠 때

1. `data/regulations/*.md`를 고칩니다. 머리글·검색어·본문을 합쳐 조각 하나가 1,000자를 넘을 수 없습니다.
   - `검색어: a · b · c`: 일상어 별칭입니다. 검색에만 쓰이고 출력되지 않습니다. 평가 질의를 보고 쓰지 말고, 조항 내용에서 뽑습니다.
   - `근거: …`: 위반 시 적용될 수 있는 조문과 처분입니다. 출력에만 쓰이고 검색에는 쓰이지 않습니다. 조항의 첫 부분에 적으면 그 조항의 모든 부분에 붙습니다.
2. `npm run corpus:build`로 `src/regulation/corpus.generated.ts`를 다시 만듭니다. 이 파일은 직접 고치지 않습니다.
3. `npm run check`를 통과시킨 뒤 배포합니다. 재색인은 필요 없습니다.

조각 id(`r001-p1`)는 파일명 가나다순으로 매겨집니다. 파일을 추가하거나 지우면 id가 바뀌므로, 빌더 지시문에 고정 id를 적어 두었다면 함께 고칩니다.

## 빌더 연결 (A2 규정 검토 카드)

- MCP 도구 카드 주소는 플랫폼 호스팅이면 `https://<slug>.<domain>/mcp`, Cloudflare Worker면 `https://<worker 주소>/mcp`입니다. 헤더는 `Authorization: Bearer <MCP_API_KEY>`이고 도구 모드를 켭니다.
- 지시문 예시:

```text
주장 목록을 search_regulations_batch로 한 번에 검색한다(product 포함). 주장 하나를 다시 찾을 때는 search_regulations(claim_text, product)를 쓴다. 두 도구의 출력 형식은 같다.
- 광고 문구 원문으로 찾지 못하면 규정 용어로 바꿔 다시 검색한다(예: "흉터 제거" → "의약품 오인 피부 표현").
- 금지표현은 kinds=["guideline"], 근거 조문은 ["law","enforcement_rule"], 처분 사례는 ["case"]로 좁혀도 된다.
- 인용은 결과 text에서 그대로 복사하고 chunk_id와 section, effective_from을 적는다. 결과에 없는 조항·기간은 쓰지 않는다.
- legal_basis는 적용될 수 있는 조문으로 인용하되, 위반 여부는 광고 맥락으로 직접 판단한다.
- 원문 전체가 필요하면 get_regulation(chunk_id).
- status가 no_results·error이거나 mode가 keyword_only면 "근거 확인 필요"를 함께 적는다.
```

## 파일

| 경로 | 내용 |
| --- | --- |
| `src/index.ts` | 라우팅(`/mcp`, `/health`), `Env` (Cloudflare Worker 진입점) |
| `src/node.ts` | 컨테이너용 Node 진입점(같은 핸들러, 환경 변수로 설정) |
| `src/regulation/workers-ai-rest.ts` | 컨테이너에서 Workers AI를 REST API로 부르는 어댑터 |
| `Dockerfile` | 플랫폼 Git 소스 빌드용 이미지 |
| `src/mcp/server.ts` | MCP 도구 정의, 인증, Origin 검사 |
| `src/regulation/semantic.ts` | bge-m3 임베딩, 코퍼스·질의 캐시, 코사인 점수 |
| `src/regulation/keyword.ts` | BM25 키워드 검색 |
| `src/regulation/search.ts` | 주장 하나의 결합(RRF) 검색, 필터, `get_regulation` |
| `src/regulation/claims.ts` | 두 검색 도구의 공통 입출력. 주장 개수 상한 없음, 텍스트는 문구 관련 발췌·근거 문자 인용으로 압축(18,000자 이내) |
| `src/shared/contracts/` | 제품 코드·검증 규칙, 검색 요청·응답 예시 |
| `src/regulation/corpus.generated.ts` | `npm run corpus:build`로 자동 생성 |
| `scripts/` | 코퍼스 생성·검사, 품질 측정 |
| `evals/dev/`, `evals/holdout/` | 개발용 질의 21개, 검증용 질의 25개 |
| `tests/` | vitest(Workers 런타임) 57개 |
