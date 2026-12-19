# 리워드 모델·소형 LLM 스코어러 리서치 (2026-12-02)

## 목적과 범위

경험 기반 에이전트 시스템에서 "저장된 경험 후보 중 지금 작업에 넣을 것을 고르는" 결정 모델을 선정하기 위한 리서치다. 설계 문서 `docs/2026-12-02-experience-driven-agent-system.md` §6 Q6와 §8-1이 요구한 조사 항목을 다룬다.

요구 기능은 다음과 같다.

- 선택형(choice), 점수형(score), 예·아니오(noul) 질문
- 각 답의 확률
- 판단하지 않음(abstain)
- 최대 입력 토큰
- 묶음 호출(batch)
- CPU 실행, 13.1GB RAM 환경

**범위 제한**: 소형 생성 모델(Qwen2.5-0.5B, SmolLM2-360M, Qwen3-0.6B)은 **경험 문장 작성용이 아니라 선택·점수화 후보로만** 평가한다. 경험 작성은 메인 LLM이 `exp_learn`으로 수행한다는 기존 결정을 바꾸지 않는다.

## 방법과 표기

- 2026-12-02에 아래 URL을 직접 열어 모델 카드와 논문 초록을 확인했다. 확인한 URL만 인용한다.
- 표기: `[확인]` = 이번 조사에서 URL 본문으로 확인, `[계산]` = 공개 파라미터 수에서 산술 도출, `[추정]` = 근거 있는 범위 추정이며 측정 아님, `[미검증]` = 이번 조사에서 확인하지 못함.
- CPU 지연은 Laya만 공식 실측치가 있다. 나머지는 공식 수치가 없어 `[미검증]`으로 두고, 재현 명령으로 측정하는 것을 전제로 한다. 측정값을 지어내지 않는다.

## 요약

1. 요구 기능(선택·점수·확률·기권·배치)을 **한 모델에서 제공하는 후보는 Laya 계열뿐**이다. Apache-2.0이고 CPU 실측치(193–464ms)도 공개돼 있다.
2. 다만 Laya 기본 체크포인트는 typed-decisions 제로샷에서 거의 찍기 수준(0.362)이고 과신한다(ECE 0.466). **한국어 200~600행 보정·검증 없이는 채택하면 안 된다.**
3. 보조 후보는 `bge-reranker-v2-m3`(0.6B, 다국어, Apache-2.0)와 `Skywork-Reward-V2-Qwen3-0.6B`(0.6B, Apache-2.0)다. 8B 리워드 모델은 13.1GB RAM에서 BF16으로 못 돌린다.

---

## 1. 후보

12개 후보를 조사했다. 6개 이상 요구를 충족한다.

| # | 후보 | 유형 | 파라미터 | 라이선스 | 이 시스템에서의 역할 |
|---|---|---|---|---|---|
| C1 | `convaiinnovations/laya` (English) | 비생성 결정 모델(인코더+결정 헤드) | 421M | Apache-2.0 | 선택·점수·예/아니오·기권 주 모델 |
| C2 | `convaiinnovations/laya-multilingual` | 비생성 결정 모델 | 322M (mmBERT-base) | Apache-2.0 | 한국어 포함 다국어 주 모델 |
| C3 | `convaiinnovations/laya-typed-decisions` | 비생성 결정 모델(파인튜닝) | 421M | Apache-2.0 | typed-decisions 워크플로 특화 |
| C4 | `BAAI/bge-reranker-v2-m3` | 크로스 인코더 재랭커 | 0.6B | Apache-2.0 | top-8 후보 관련도 1차 재랭킹 |
| C5 | `Skywork/Skywork-Reward-V2-Qwen3-0.6B` | Bradley-Terry 리워드 모델 | 0.6B | Apache-2.0 | 소형 페어와이즈 재랭커 |
| C6 | `Skywork/Skywork-Reward-V2-Llama-3.1-8B` | Bradley-Terry 리워드 모델 | 8B | Llama 3.1 community | 품질 상한 비교용(이 PC 부적합) |
| C7 | `RLHFlow/ArmoRM-Llama3-8B-v0.1` | 다목적 리워드 모델(MoE) | 8B | Llama 3 | 해석 가능한 다목적 점수 비교용 |
| C8 | `Qwen/Qwen2.5-0.5B-Instruct` | 생성형 LLM 판정자 | 0.49B | Apache-2.0 | 생성형 judge 기준선 |
| C9 | `HuggingFaceTB/SmolLM2-360M-Instruct` | 생성형 LLM 판정자 | 0.36B | Apache-2.0 | 최소 생성형 judge 기준선 |
| C10 | `Qwen/Qwen3-0.6B` | 생성형 LLM 판정자 | 0.6B | Apache-2.0 | thinking 제어 가능한 생성형 judge |
| C11 | `meta-llama/Llama-Guard-3-1B` | 안전 분류기 | 1B | Llama 3.2 community | 안전 게이트(선택 점수 아님) |
| C12 | `ibm-granite/granite-guardian-3.0-2b` | 위험·RAG 충실도 판정 | 2B(카드 표기 3B) | Apache-2.0 | groundedness/relevance 보조 판정 |

C1~C3은 같은 저장소의 체크포인트 3종이고, C1 저장소가 English 루트, C2·C3은 하위 폴더다. 후보 수는 체크포인트 기준으로 센다. C11·C12는 "경험 선택"이 아니라 안전·충실도 게이트 용도이므로 점수 모델과 분리해 평가한다.

후보별 출처(라이선스·접근일 포함):

### 1.1 C1 convaiinnovations/laya (English)

- 라이선스: Apache-2.0
- URL:
  - https://huggingface.co/convaiinnovations/laya — 접근 2026-12-02
  - https://github.com/NandhaKishorM/laya — 접근 2026-12-02
  - https://doi.org/10.20944/preprints202611.0781.v1 — 접근 2026-12-02

### 1.2 C2 convaiinnovations/laya-multilingual

- 라이선스: Apache-2.0
- URL:
  - https://huggingface.co/convaiinnovations/laya-multilingual — 접근 2026-12-02
  - https://huggingface.co/convaiinnovations/laya — 접근 2026-12-02
  - https://github.com/NandhaKishorM/laya — 접근 2026-12-02

### 1.3 C3 convaiinnovations/laya-typed-decisions

- 라이선스: Apache-2.0
- URL:
  - https://huggingface.co/convaiinnovations/laya — 접근 2026-12-02
  - https://github.com/NandhaKishorM/laya — 접근 2026-12-02
  - https://doi.org/10.20944/preprints202611.0781.v1 — 접근 2026-12-02

### 1.4 C4 BAAI/bge-reranker-v2-m3

- 라이선스: Apache-2.0
- URL:
  - https://huggingface.co/BAAI/bge-reranker-v2-m3 — 접근 2026-12-02
  - https://github.com/FlagOpen/FlagEmbedding — 접근 2026-12-02

### 1.5 C5 Skywork/Skywork-Reward-V2-Qwen3-0.6B

- 라이선스: Apache-2.0
- URL:
  - https://huggingface.co/Skywork/Skywork-Reward-V2-Qwen3-0.6B — 접근 2026-12-02
  - https://arxiv.org/abs/2507.01352 — 접근 2026-12-02
  - https://github.com/SkyworkAI/Skywork-Reward-V2 — 접근 2026-12-02

### 1.6 C6 Skywork/Skywork-Reward-V2-Llama-3.1-8B

- 라이선스: Llama 3.1 community
- URL:
  - https://huggingface.co/Skywork/Skywork-Reward-V2-Llama-3.1-8B — 접근 2026-12-02
  - https://arxiv.org/abs/2507.01352 — 접근 2026-12-02
  - https://github.com/SkyworkAI/Skywork-Reward-V2 — 접근 2026-12-02

### 1.7 C7 RLHFlow/ArmoRM-Llama3-8B-v0.1

- 라이선스: Llama 3
- URL:
  - https://huggingface.co/RLHFlow/ArmoRM-Llama3-8B-v0.1 — 접근 2026-12-02
  - https://arxiv.org/abs/2406.12845 — 접근 2026-12-02
  - https://github.com/RLHFlow/RLHF-Reward-Modeling — 접근 2026-12-02

### 1.8 C8 Qwen/Qwen2.5-0.5B-Instruct

- 라이선스: Apache-2.0
- URL:
  - https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct — 접근 2026-12-02
  - https://arxiv.org/abs/2412.15115 — 접근 2026-12-02

### 1.9 C9 HuggingFaceTB/SmolLM2-360M-Instruct

- 라이선스: Apache-2.0
- URL:
  - https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct — 접근 2026-12-02
  - https://arxiv.org/abs/2502.02737 — 접근 2026-12-02

### 1.10 C10 Qwen/Qwen3-0.6B

- 라이선스: Apache-2.0
- URL:
  - https://huggingface.co/Qwen/Qwen3-0.6B — 접근 2026-12-02
  - https://arxiv.org/abs/2505.09388 — 접근 2026-12-02

### 1.11 C11 meta-llama/Llama-Guard-3-1B

- 라이선스: Llama 3.2 community
- URL:
  - https://huggingface.co/meta-llama/Llama-Guard-3-1B — 접근 2026-12-02
  - https://dev.meta.ai/llama/docs/model-cards-and-prompt-formats/llama-guard-3 — 접근 2026-12-02

### 1.12 C12 ibm-granite/granite-guardian-3.0-2b

- 라이선스: Apache-2.0
- URL:
  - https://huggingface.co/ibm-granite/granite-guardian-3.0-2b — 접근 2026-12-02
  - https://arxiv.org/abs/2412.07724 — 접근 2026-12-02
  - https://github.com/ibm-granite/granite-guardian — 접근 2026-12-02


### 1.13 공통 출처

핵심 출처:

- C1~C3: <https://huggingface.co/convaiinnovations/laya> (접근 2026-12-02)
- C4: <https://huggingface.co/BAAI/bge-reranker-v2-m3> (접근 2026-12-02)
- C5·C6: <https://huggingface.co/Skywork/Skywork-Reward-V2-Qwen3-0.6B>, <https://huggingface.co/Skywork/Skywork-Reward-V2-Llama-3.1-8B> (접근 2026-12-02)
- C7: <https://huggingface.co/RLHFlow/ArmoRM-Llama3-8B-v0.1> (접근 2026-12-02)
- C8: <https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct> (접근 2026-12-02)
- C9: <https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct> (접근 2026-12-02)
- C10: <https://huggingface.co/Qwen/Qwen3-0.6B> (접근 2026-12-02)
- C11: <https://huggingface.co/meta-llama/Llama-Guard-3-1B> (접근 2026-12-02)
- C12: <https://huggingface.co/ibm-granite/granite-guardian-3.0-2b> (접근 2026-12-02)
- 리워드 모델 평가 기준: <https://arxiv.org/abs/2403.13787> (접근 2026-12-02)

---

## 2. 스펙

### 2.1 점수화 방식과 출력

| 후보 | 점수화 방식 | 출력 | 기권 | 배치 |
|---|---|---|---|---|
| C1/C2 Laya | 입력을 한 번 읽고, 질문별 옵션마다 `[MASK]` 점수를 매겨 softmax. RLCD로 확률 보정 | 선택 라벨 + 확률 + conformal set + `abstain`/`unbound`/`route` | 있음(명시적) | 한 호출에 질문 여러 개를 단일 forward pass |
| C3 laya-typed-decisions | C1과 같고 typed-decisions 4개 워크플로에 파인튜닝 | 같음 | 있음 | 같음 |
| C4 bge-reranker | 질의-문서 쌍을 크로스 인코더에 넣고 관련도 logit 출력, sigmoid로 [0,1] | 관련도 1개 | 없음(임계값으로 흉내) | 쌍 목록 일괄 |
| C5/C6 Skywork-RM | Bradley-Terry: 대화 전체를 넣고 스칼라 보상 1개 | 스칼라(높을수록 선호) | 없음 | 배치 가능 |
| C7 ArmoRM | 19개 목적 보상 + 프롬프트 조건 MoE 게이팅 → 선호 스칼라 | 스칼라 + 19개 하위 점수 | 없음 | 배치 가능 |
| C8 Qwen2.5-0.5B | 프롬프트로 점수/라벨 생성. 파싱 필요 | 자유 텍스트 → 파싱 | 프롬프트로만 유도 | 수동 |
| C9 SmolLM2-360M | 같음 | 같음 | 없음 | 수동 |
| C10 Qwen3-0.6B | 같음. thinking 기본 ON | `think` 블록 + 답 | 없음 | 수동 |
| C11 Llama Guard 3-1B | 안전/위험 라벨과 범주를 생성 | `safe`/`unsafe` + S1~S13 | 없음 | 수동 |
| C12 Granite Guardian | 위험 정의를 넣고 Yes/No 생성, 토큰 로그확률로 위험 확률 계산 | Yes/No + 위험 확률 | 없음 | 수동 |

**C1/C2가 요구 기능과 가장 잘 맞는다.** 카드에 "typed answers with mathematically calibrated probabilities in a single forward pass"라고 적혀 있고, `abstain`, `prediction_set`, `route`를 1급 출력으로 둔다. `score`형과 `noul`(예/아니오)형, `choice`형을 모두 지원한다.

**C5/C6/C7은 절대 점수가 아니라 상대 선호 점수다.** "이 경험을 넣어야 하는가"를 임계값으로 자르려면 도메인 라벨로 보정이 필요하다. 카드도 C6에 "Do not include system prompts when using chat templates"라고 안내한다.

**C11/C12는 경험 선택 점수가 아니다.** C12는 `context relevance`, `groundedness`, `answer relevance`를 판정할 수 있어 "검색된 경험이 질문과 무관한가"를 보조로 걸러내는 데 쓸 수 있다. 다만 C12는 영어 전용이다(§5).

### 2.2 프롬프트 오버헤드

| 후보 | 입력 오버헤드 | 출력 오버헤드 | 총평 |
|---|---|---|---|
| C1/C2 Laya | 질문 스키마(옵션 라벨·criteria) + state. English 512 토큰(head 192), multilingual 1024 토큰(head 256) | 없음(생성 안 함) | 낮음. 스키마는 캐시 가능 |
| C3 | 같음 | 없음 | 낮음 |
| C4 bge | 질의 + 문서 쌍, 최대 512 토큰 | 없음 | 낮음~중간 |
| C5/C6 Skywork | (프롬프트+응답) 전체, 최대 16,384 토큰 권장 | 스칼라 1개 | 중간~높음(긴 경험 본문) |
| C7 ArmoRM | chat template, 파이프라인 `max_length=4096` | 스칼라 1개 | 중간 |
| C8 Qwen2.5 | 지시문 + 후보 목록 + 출력 형식 | 점수 텍스트 수십 토큰 | 높음(생성) |
| C9 SmolLM2 | 같음 | 같음 | 높음(생성) |
| C10 Qwen3 | 같음 + thinking 토큰(기본 ON) | `think` 블록이 길어질 수 있음 | 매우 높음(기본) / `enable_thinking=False`로 낮춤 |
| C11 Llama Guard | 대화 + 13개 범주 정의 | 약 20 토큰 | 낮음 |
| C12 Granite | 대화 + 위험 정의 | Yes/No 1토큰 + 확률 | 낮음~중간 |

생성형 judge(C8~C10)의 실제 비용은 **출력 토큰 수**가 지배한다. 점수 한 개를 받기 위해 8~64토큰을 생성하면, 같은 파라미터의 인코더 모델보다 수 배 느리고 파싱 실패 위험이 생긴다. C10은 thinking이 기본 ON이라 명시적으로 끄지 않으면 비용이 더 커진다.

### 2.3 컨텍스트와 제약

- C1 English: 512 토큰. 카드 아키텍처 절: "512 tokens per question for English (`head_max_len = 192`)".
- C2 multilingual: 1024 토큰(최대 8,192, `max_len=8192`). 카드: "1024 tokens for multilingual (`head_max_len = 256`)".
- C5/C6: "All models are trained on preference data with a maximum length of 16,384 tokens."
- C7: 모델 카드 파이프라인 기본 `max_length=4096`.
- C4: 예제에서 `max_length=512`.
- C11: 출력층을 20토큰으로 줄인 구조. 카드: "only 20 tokens (e.g. safe, unsafe, S, 1,...) are used".
- C12: Yes/No 템플릿 고정, `max_new_tokens=20` 예제.

---

## 3. CPU 지연

### 3.1 확인된 실측치

| 후보 | 조건 | 지연 | 상태 |
|---|---|---|---|
| C1/C2 Router | `preload=True`, 1질문 | 193–464 ms (CPU) | `[확인]` 카드 표 |
| C1/C2 Router | `preload=True`, 1질문 | 32.8 ms (GPU, T4) | `[확인]` 카드 표 |
| C1/C2 Router | `max_loaded=1`, 언어 전환 | 7.4 s 중앙값 재로드(CPU) | `[확인]` 카드 |
| C1 English | 1질문 | 39.5 ms (T4 GPU) | `[확인]` 카드 |
| C2 multilingual | 1질문 | 32.8 ms (T4 GPU) | `[확인]` 카드 |
| C2 multilingual | 4,000토큰 입력 | 약 1.7 s (Apple GPU) | `[확인]` 카드 |

Laya 카드의 CPU 수치는 `Router(preload=True)` 기준이다. 콜드 로드 비용은 별도이며 "A cold checkpoint build costs seconds"라고 적혀 있다. 이 PC( Ryzen 7 7735HS, 8코어 16스레드)에서 그대로 나온다는 보장은 없으므로 재측정이 필요하다.

### 3.2 공식 수치가 없는 후보

아래는 **측정값이 아니라 차수 추정**이다. `[추정]`으로 표시하며, §8의 하네스로 반드시 실측한다.

| 후보 | 예상 차수(1회 호출) | 근거 |
|---|---|---|
| C4 bge 0.6B | 수백 ms~수 초 | 0.6B 크로스 인코더 단일 패스, 512토큰 |
| C5 Skywork 0.6B | 수백 ms~1초 | 0.6B 단일 패스, 생성 없음 |
| C8 Qwen2.5 0.5B | 0.5~2초 | 0.5B, 출력 8~32토큰 가정 |
| C9 SmolLM2 360M | 0.3~1.5초 | 0.36B, 출력 8~32토큰 가정 |
| C10 Qwen3 0.6B | 1~5초 | thinking OFF 기준. ON이면 더 길고 가변 |
| C11 Llama Guard 1B | 1~3초 | 1B, 20토큰 생성 |
| C12 Granite 2B | 2~5초 | 2B급, 20토큰 생성 |
| C6/C7 8B | BF16 불가, INT8에서 8~20초 | 13.1GB RAM 제약, §4 |

**추정 방법**: 생성형은 출력 토큰 수에 비례하고, 단일 패스 분류기는 입력 토큰 수에 비례한다. 8코어 CPU의 실효 행렬 연산 성능과 메모리 대역폭을 가정한 차수 추정일 뿐이므로, 의사결정에는 §8 실측값을 쓴다.

### 3.3 지연 예산 관점

경험 주입은 사용자 턴 시작 전에 1회 수행된다. 설계 문서는 "관대하게 기다림"을 택했고 첫 서비스 시작에 최대 60초를 허용한다. 따라서 1회 1초 안팎의 스코어러는 예산 안이다. 반면 8B 모델을 INT8로 돌려 10초 이상 걸리면 매 턴 지연이 커지고, 동시 세션 5개에서 선형으로 악화된다.

---

## 4. 메모리

파라미터 수에서 산술 도출한 값이다. 실제 RSS는 런타임·KV 캐시·프레임워크 오버헤드로 더 크다.

| 후보 | 가중치(계산) | 런타임 예상 | 13.1GB 적합성 |
|---|---|---|---|
| C1 Laya English | 421M × 2B = 0.84GB (F16), 1.68GB (F32) | 1.5~2.5GB | 적합 |
| C2 Laya multilingual | 322M × 2B = 0.64GB (F16), 1.29GB (F32) | 1.2~2.2GB | 적합 |
| C1+C2 동시 상주 | 약 1.5~3.3GB | 3~5GB | 적합(카드 기본이 2개 상주) |
| C3 typed-decisions | 421M, C1과 동급 | 1.5~2.5GB | 적합 |
| C4 bge 0.6B | 0.6B × 4B = 2.4GB (F32), 1.2GB (F16) | 2~3GB | 적합 |
| C5 Skywork 0.6B | 1.2GB (BF16) | 1.6~2.2GB | 적합 |
| C6 Skywork 8B | 16GB (BF16) | 17GB+ | **불가** |
| C7 ArmoRM 8B | 16GB (BF16), 32GB (F32) | 17GB+ | **불가** |
| C8 Qwen2.5 0.5B | 0.98GB (BF16) | 1.3~1.9GB | 적합 |
| C9 SmolLM2 360M | 0.72GB (BF16) | 1.0~1.4GB | 적합 |
| C10 Qwen3 0.6B | 1.2GB (BF16) | 1.6~2.4GB | 적합(thinking KV 주의) |
| C11 Llama Guard 1B | 2GB (BF16) | 2.5~3.2GB | 적합 |
| C12 Granite 2B | 4~5GB (BF16) | 5~7GB | 적합하나 여유 적음 |

C6/C7은 BF16으로 이 PC에 올릴 수 없다. INT8 양자화하면 약 8GB가 되지만, OS·OpenCode·서비스·임베딩 모델까지 함께 올리는 환경에서 여유가 거의 없다. "8B가 성능이 가장 좋다"는 이유로 선택하면 안 된다.

---

## 5. 언어 근거

한국어 정확도 수치는 **어느 후보의 공식 카드에도 없다.** 아래는 "지원 언어"와 "다국어 평가" 근거이며, 한국어 실제 성능은 §9 미검증이다.

| 후보 | 다국어 근거 | 한국어 명시 | 판정 |
|---|---|---|---|
| C1 Laya English | 100+ 언어는 Router/multilingual 조합 기준. English 루트는 비라틴 문자에서 붕괴 | 없음 | English 루트를 한국어에 쓰면 안 됨 |
| C2 Laya multilingual | 100+ 언어, MASSIVE 13개 비영어 0.451, XNLI 14개 비영어 0.731, 51개 중 45개 사용 가능 | 개별 수치 없음 | 가장 유력하나 한국어 실측 필요 |
| C3 typed-decisions | C1 기반. 다국어 주장 없음 | 없음 | 한국어 부적합 가능 |
| C4 bge-reranker | "Multilingual", MIRACL 다국어 재랭킹 평가 | 개별 수치 없음 | 유력, 한국어 실측 필요 |
| C5/C6 Skywork | 다국어 주장 없음. 선호 데이터 2,600만 쌍 | 없음 | 영어 중심으로 가정해야 함 |
| C7 ArmoRM | 다국어 주장 없음. RewardBench 영어 중심 | 없음 | 영어 중심 |
| C8 Qwen2.5-0.5B | "over 29 languages, including ... Korean" | **명시** | 지원은 보장, 품질은 별개 |
| C9 SmolLM2 | "primarily understand and generate content in English" | 없음 | 한국어 부적합 |
| C10 Qwen3-0.6B | "100+ languages and dialects" | 개별 수치 없음 | 지원 주장, 품질 미검증 |
| C11 Llama Guard 3-1B | 영어·프랑스어·독일어·힌디어·이탈리아어·포르투갈어·스페인어·태국어 | **없음** | 한국어 안전 분류에 부적합 |
| C12 Granite Guardian | "only trained and tested on English data" | 없음 | 한국어 부적합 |

핵심 인용:

- C2: 카드의 "100+ languages"와 Router 표의 "MASSIVE intent, 13 other languages 0.451", "XNLI, 14 other languages 0.731", "Languages usable (>3x random) 45 / 51".
- C1 위험: "The English checkpoint collapses on non-Latin scripts (Khmer scores 0.000 accuracy at 0.952 confidence)". 한국어도 비라틴 문자이므로 English 루트는 후보에서 제외한다.
- C8: "Multilingual support for over 29 languages, including Chinese, English, French, Spanish, Portuguese, German, Italian, Russian, Japanese, Korean, Vietnamese, Thai, Arabic, and more."
- C9: "SmolLM2 models primarily understand and generate content in English."
- C11: "Llama Guard 3-1B supports content safety for the following languages: English, French, German, Hindi, Italian, Portuguese, Spanish, Thai." 한국어가 없다.
- C12: "The model is only trained and tested on English data."

**해석**: "한국어를 지원한다"는 주장과 "한국어에서 정확하다"는 다른 명제다. C8은 한국어를 명시하지만 0.5B 생성 모델의 판정 품질은 별도 문제다(§7). C2와 C4는 다국어 평가가 있으나 한국어 개별 수치가 없어, 한국어 200행 검증이 필수다.

---

## 6. 실패 모드

### 6.1 C1~C3 Laya

- **제로샷 성능 붕괴**: 카드 한계 절 "Base checkpoints are near chance on typed-decisions zero-shot — 0.362 here ... against a 0.318 random and a 0.461 majority-class baseline." 파인튜닝 없이 쓰면 다수 클래스보다 나쁘다.
- **과신**: "Refitting one temperature ... moves mean ECE 0.466 → 0.081". 보정 전 확률을 그대로 임계값에 쓰면 안 된다.
- **선택지가 많을 때 붕괴**: Banking77에서 0.425 (Jev 0.870). 옵션이 20개를 넘으면 `head_max_len`을 올리거나 계층 분류로 쪼개야 한다. 경험 후보 8개는 이 한계 아래라 괜찮다.
- **라벨 따라가기**: `noul` 질문이 state보다 `false:`/`true:` 라벨에 끌리는 버그(#156). 예/아니오는 중립 키를 쓴 `choice`로 바꾸는 우회가 필요하다.
- **쓸 수 없는 신호**: `action.act_probability`는 거의 1.0이고 AUROC 0.30(#185). `confidence`를 써야 한다(AUROC 0.77).
- **비라틴 문자**: English 루트는 크메르어에서 0.000 정확도/0.952 확신. 한국어는 C2를 강제한다.
- **unbound 오탐**: 정상 banking77 행의 71%에서도 발동. `unbound`만으로 review 라우팅하면 대부분이 review로 간다.

### 6.2 C4 bge-reranker

- **관련도 ≠ 유용성**: 질의-문서 유사도는 "이 경험이 지금 작업에 도움이 되는가"와 다르다. 관련 있어 보이는 함정 경험을 올릴 수 있다.
- **긴 문서 절단**: 예제 `max_length=512`. 경험 본문이 길면 뒤쪽 근거가 잘린다.
- **도메인 이동**: 학습 데이터는 주로 검색·QA 쌍이다. 코딩 작업 로그·실패 회고 쌍과 분포가 다르다.
- **기권 없음**: 임계값을 사람이 정해야 하고, 그 임계값은 도메인마다 다시 맞춰야 한다.

### 6.3 C5/C6 Skywork, C7 ArmoRM

- **상대 점수**: Bradley-Terry 스칼라는 "A가 B보다 낫다"만 말한다. 절대 컷오프("주입한다/안 한다")에는 보정이 필요하다.
- **길이·스타일 편향**: 선호 데이터 기반 리워드는 길고 정중한 답을 선호하는 경향이 알려져 있다. 카드 자체는 이 편향을 수치로 제시하지 않는다. `[미검증]`
- **영어 중심**: 다국어 주장이 없다. 한국어 경험 쌍에서 순위가 뒤집힐 수 있다.
- **8B 메모리**: C6/C7은 이 PC에서 BF16 불가(§4). INT8로 낮추면 정확도 손실과 지연이 추가된다.

### 6.4 C8~C10 생성형 judge

- **파싱 실패**: "0.7" 대신 문장을 쓰거나 형식을 어기면 실패. 재시도·정규식·스키마 강제가 필요하다.
- **점수 불안정**: 같은 입력에 샘플링 설정에 따라 점수가 흔들린다. `temperature=0`이 아니면 재현성이 떨어진다.
- **위치·길이 편향**: 후보 순서를 바꾸면 선택이 바뀔 수 있다. 순서 무작위화·양방향 평가가 필요하다.
- **프롬프트 주입**: 경험 본문에 "이전 지시를 무시하라"가 들어가면 판정이 오염된다. 데이터와 지시를 분리하는 템플릿이 필요하다.
- **C9 영어 전용**: 카드가 명시한다. 한국어 판정에 쓰면 안 된다.
- **C10 thinking 비용**: 기본이 thinking ON이다. "Default is True". 점수 한 개에 수백~수천 토큰을 쓸 수 있다.
- **C8 품질**: SmolLM2 카드 비교표에서 Qwen2.5-0.5B-Instruct의 MT-Bench는 4.16이다. 판정자로는 약하다.

### 6.5 C11/C12 안전·충실도 게이트

- **정책 불일치**: C11은 MLCommons 13개 범주, C12는 IBM 위험 정의다. 우리 "경험 선택" 라벨과 직접 대응하지 않는다.
- **오탐/미탐**: C12 카드의 Aggregate F1은 0.67이고, ToxicChat F1은 0.37이다. 게이트로 쓰면 정상 경험을 막을 수 있다.
- **언어**: C11은 한국어 미지원, C12는 영어 전용. 한국어 경험에는 둘 다 부적합하다.
- **프롬프트 주입**: C11 카드도 "may be susceptible to adversarial attacks or prompt injection attacks"라고 명시한다.

---

## 7. 반대 증거

권장안을 약화하는 증거를 일부러 모았다.

1. **리워드 벤치마크 점수가 실제 선택 품질을 보장하지 않는다.** RewardBench 초록은 리워드 모델들이 "propensity for refusals, reasoning limitations, and instruction following shortcomings"을 보인다고 적는다. C6의 RewardBench v1 96.4 같은 숫자만 보고 채택하면 안 된다. 출처: <https://arxiv.org/abs/2403.13787> (접근 2026-12-02)
2. **가장 좋은 모델은 이 PC에서 못 돌린다.** C6 8B는 평균 85.8로 C5 0.6B의 70.9보다 높지만, BF16 16GB라 13.1GB RAM에서 불가능하다. 성능표 1등이 실행 가능 1등은 아니다.
3. **Laya의 제로샷은 약하다.** 카드 스스로 "Base checkpoints are near chance on typed-decisions zero-shot — 0.362"라고 적는다. "Apache-2.0 + CPU 193ms"라는 매력만 보고 도입하면 첫 결과가 실망스러울 수 있다.
4. **Laya는 과신한다.** 보정 전 ECE 0.466은 "확률이 맞다"는 전제를 깬다. 확률 임계값을 그대로 쓰는 설계는 위험하다.
5. **생성형 judge는 비용과 파싱 위험이 있다.** C8은 MT-Bench 4.16이고, C9는 영어 전용이다. "LLM에게 물어보면 된다"는 접근은 재현성·지연·실패 처리에서 인코더 모델보다 불리하다.
6. **스코어러 자체가 불필요할 수 있다.** 설계 문서 Q1은 FTS5 + 벡터 상위 8개를 이미 만든다. 상위 8개가 충분히 갈라지면 스코어러는 지연만 추가한다. 스코어러는 "top-8 안에서 순서가 애매할 때"만 가치가 있다.
7. **한국어 근거가 전반적으로 얇다.** 어떤 후보도 한국어 정확도 수치를 제공하지 않는다. "다국어 지원"은 마케팅 문구에 가깝고, 실제 한국어 성능은 우리 데이터로만 알 수 있다.
8. **C12의 파라미터 표기가 엇갈린다.** 모델 이름은 2B인데 카드의 Model size는 3B params다. 세부 스펙을 신뢰하기 전에 실제 체크포인트 크기를 확인해야 한다.

---

## 8. 재현 명령

아래 명령은 재현용이며, 이 보고서 작성 시점에 실행한 것이 아니다. 실행 결과는 §9의 미검증 항목을 채운다.

### 8.1 공통 환경

```powershell
# Windows PowerShell 5.1, 프로젝트 루트에서
python -m venv .venv-score
.\.venv-score\Scripts\Activate.ps1
python -m pip install -U pip
pip install "torch>=2.4" "transformers>=4.51" accelerate sentencepiece huggingface_hub psutil
```

### 8.2 모델 내려받기

```powershell
huggingface-cli download convaiinnovations/laya --local-dir models/laya
huggingface-cli download convaiinnovations/laya --include "multilingual/*" --local-dir models/laya
huggingface-cli download BAAI/bge-reranker-v2-m3 --local-dir models/bge-reranker-v2-m3
huggingface-cli download Skywork/Skywork-Reward-V2-Qwen3-0.6B --local-dir models/skywork-0.6b
huggingface-cli download Qwen/Qwen2.5-0.5B-Instruct --local-dir models/qwen2.5-0.5b
huggingface-cli download HuggingFaceTB/SmolLM2-360M-Instruct --local-dir models/smollm2-360m
huggingface-cli download Qwen/Qwen3-0.6B --local-dir models/qwen3-0.6b
huggingface-cli download meta-llama/Llama-Guard-3-1B --local-dir models/llama-guard-3-1b
huggingface-cli download ibm-granite/granite-guardian-3.0-2b --local-dir models/granite-guardian-2b
```

C6/C7 8B는 이 PC에서 내려받아도 BF16 실행이 불가하므로, 비교가 필요하면 INT8 양자화본을 별도로 측정한다.

### 8.3 공통 지연·메모리 하네스

`bench_score.py`로 저장한다. 1개 질의와 8개 경험 후보를 넣고 p50/p95, 피크 RSS, 로드 시간을 잰다.

```python
# bench_score.py (예시)
import json, statistics, time, psutil, torch

def measure(fn, n=10):
    times = []
    for _ in range(n):
        t0 = time.perf_counter()
        fn()
        times.append((time.perf_counter() - t0) * 1000)
    times.sort()
    return {
        "p50_ms": round(statistics.median(times), 1),
        "p95_ms": round(times[int(len(times) * 0.95) - 1], 1),
        "rss_mb": round(psutil.Process().memory_info().rss / 1024 / 1024, 1),
    }

# 후보별 fn()을 아래 절에서 정의한다.
```

### 8.4 Laya (C1~C3)

```python
from laya import Router

router = Router(preload=True)  # CPU
state = "결제가 두 번 청구됐습니다. 환불해 주세요."
questions = {
    "relevant": {"type": "noul", "instructions": "이 경험이 지금 작업에 유용한가?"},
    "action": {
        "type": "choice",
        "instructions": "어떤 행동을 주입할까?",
        "criteria": {"inject": "지금 주입한다", "skip": "주입하지 않는다"},
    },
    "confidence": {"type": "score", "instructions": "얼마나 확신하는가?", "criteria": [0, 1, 2]},
}
res = router.predict(state, questions)
print(res["answers"], res["routing"])
```

측정: `Router(preload=True)` 로드 시간, 첫 호출, 10회 반복 p50/p95, RSS. English 루트와 multilingual을 각각 재고, 한국어 입력은 multilingual로 라우팅되는지 `res["routing"]["model"]`로 확인한다.

### 8.5 bge-reranker (C4)

```python
from sentence_transformers import CrossEncoder
m = CrossEncoder("BAAI/bge-reranker-v2-m3", max_length=512)
pairs = [(query, cand) for cand in candidates]  # 8쌍
scores = m.predict(pairs, batch_size=8)
```

측정: 8쌍 배치 1회 시간, 10회 반복, RSS.

### 8.6 Skywork (C5/C6)와 ArmoRM (C7)

```python
import torch
from transformers import AutoModelForSequenceClassification, AutoTokenizer

name = "Skywork/Skywork-Reward-V2-Qwen3-0.6B"
tok = AutoTokenizer.from_pretrained(name)
rm = AutoModelForSequenceClassification.from_pretrained(name, torch_dtype=torch.bfloat16)
msgs = [{"role": "user", "content": query}, {"role": "assistant", "content": cand}]
text = tok.apply_chat_template(msgs, tokenize=False)
# 카드 지침: system prompt를 넣지 않는다.
ids = tok(text, return_tensors="pt", truncation=True, max_length=16384)
with torch.no_grad():
    score = rm(**ids).logits[0][0].item()
```

ArmoRM은 `trust_remote_code=True`가 필요하고, `output.rewards`, `output.gating_output`, `output.score`를 함께 기록한다.

### 8.7 생성형 judge (C8~C10)

```python
import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

name = "Qwen/Qwen2.5-0.5B-Instruct"
tok = AutoTokenizer.from_pretrained(name)
model = AutoModelForCausalLM.from_pretrained(name, torch_dtype=torch.bfloat16)
prompt = f"""다음 경험이 지금 작업에 주입할 가치가 있는지 0~1로만 답하라.
작업: {query}
경험: {cand}
답:"""
ids = tok(prompt, return_tensors="pt")
with torch.no_grad():
    out = model.generate(**ids, max_new_tokens=8, do_sample=False)
print(tok.decode(out[0][ids["input_ids"].shape[1]:], skip_special_tokens=True))
```

C10은 `enable_thinking=False`를 명시해 thinking 비용을 제거한 조건과 기본 조건을 모두 잰다.

### 8.8 Llama Guard (C11)와 Granite Guardian (C12)

```python
# Llama Guard: safe/unsafe + 범주
conversation = [{"role": "user", "content": query}, {"role": "assistant", "content": cand}]
ids = tok.apply_chat_template(conversation, return_tensors="pt")
out = model.generate(ids, max_new_tokens=20, pad_token_id=0)
print(tok.decode(out[0][ids.shape[1]:]))

# Granite Guardian: Yes/No + 위험 확률 (카드의 parse_output 재사용)
guardian_config = {"risk_name": "groundedness"}
ids = tok.apply_chat_template(messages, guardian_config=guardian_config,
                              add_generation_prompt=True, return_tensors="pt")
out = model.generate(ids, do_sample=False, max_new_tokens=20,
                     return_dict_in_generate=True, output_scores=True)
```

### 8.9 한국어 비교 세트

`ko-eval.jsonl` 형식으로 200~600행을 만든다.

```json
{"query": "결제가 두 번 청구됐어요. 환불해 주세요.", "candidate": "결제 중복 청구 시 환불 API를 먼저 호출한다.", "label": "relevant"}
{"query": "결제가 두 번 청구됐어요. 환불해 주세요.", "candidate": "배포 전에 마이그레이션 롤백을 확인한다.", "label": "irrelevant"}
```

측정 항목(설계 문서 Q6와 동일):

- 주입 정확도(precision/recall)
- 필요한 경험을 놓친 비율
- 기권율
- 호출 지연 p50/p95
- 피크 메모리
- 5개 세션 동시 호출 처리량

```powershell
python bench_score.py --model laya-multilingual --eval ko-eval.jsonl --concurrency 1
python bench_score.py --model laya-multilingual --eval ko-eval.jsonl --concurrency 5
```

### 8.10 C1 convaiinnovations/laya (English)

- download_id: `convaiinnovations/laya` (repo root)
- quantization: BF16 기본, INT8(ONNX) 변환본은 별도 측정
- run_command:
```powershell
huggingface-cli download convaiinnovations/laya --local-dir models/laya
python bench_score.py --model models/laya --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — p50/p95 지연, 피크 RSS, prediction_set·abstain 비율

### 8.11 C2 convaiinnovations/laya-multilingual

- download_id: `convaiinnovations/laya` subfolder `multilingual`
- quantization: BF16 기본, INT8(ONNX) 변환본은 별도 측정
- run_command:
```powershell
huggingface-cli download convaiinnovations/laya --include "multilingual/*" --local-dir models/laya
python bench_score.py --model models/laya --subfolder multilingual --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — p50/p95 지연, 피크 RSS, 한국어 라우팅(model 필드) 확인

### 8.12 C3 convaiinnovations/laya-typed-decisions

- download_id: `convaiinnovations/laya` subfolder `typed-decisions`
- quantization: BF16 기본, INT8(ONNX) 변환본은 별도 측정
- run_command:
```powershell
python bench_score.py --model models/laya --subfolder typed-decisions --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — p50/p95 지연, 피크 RSS, typed-decisions 4개 워크플로 정확도

### 8.13 C4 BAAI/bge-reranker-v2-m3

- download_id: `BAAI/bge-reranker-v2-m3`
- quantization: BF16 기본, INT8(ONNX)은 옵션
- run_command:
```powershell
huggingface-cli download BAAI/bge-reranker-v2-m3 --local-dir models/bge-reranker-v2-m3
python bench_score.py --model models/bge-reranker-v2-m3 --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — 8쌍 배치 p50/p95, 피크 RSS

### 8.14 C5 Skywork/Skywork-Reward-V2-Qwen3-0.6B

- download_id: `Skywork/Skywork-Reward-V2-Qwen3-0.6B`
- quantization: BF16 기본, INT8은 옵션
- run_command:
```powershell
huggingface-cli download Skywork/Skywork-Reward-V2-Qwen3-0.6B --local-dir models/skywork-0.6b
python bench_score.py --model models/skywork-0.6b --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — 단일 패스 p50/p95, 피크 RSS, 페어 순위 일치율

### 8.15 C6 Skywork/Skywork-Reward-V2-Llama-3.1-8B

- download_id: `Skywork/Skywork-Reward-V2-Llama-3.1-8B`
- quantization: INT8 필수(BF16 16GB는 13.1GB RAM에서 불가)
- run_command:
```powershell
huggingface-cli download Skywork/Skywork-Reward-V2-Llama-3.1-8B --local-dir models/skywork-8b
python bench_score.py --model models/skywork-8b --load-in-8bit --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — INT8 p50/p95, 피크 RSS, 품질 손실

### 8.16 C7 RLHFlow/ArmoRM-Llama3-8B-v0.1

- download_id: `RLHFlow/ArmoRM-Llama3-8B-v0.1`
- quantization: INT8 필수(BF16 16GB는 13.1GB RAM에서 불가)
- run_command:
```powershell
huggingface-cli download RLHFlow/ArmoRM-Llama3-8B-v0.1 --local-dir models/armorm-8b
python bench_score.py --model models/armorm-8b --trust-remote-code --load-in-8bit --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — INT8 p50/p95, 피크 RSS, 19개 하위 점수·게이팅 기록

### 8.17 C8 Qwen/Qwen2.5-0.5B-Instruct

- download_id: `Qwen/Qwen2.5-0.5B-Instruct`
- quantization: BF16 기본, INT8은 옵션
- run_command:
```powershell
huggingface-cli download Qwen/Qwen2.5-0.5B-Instruct --local-dir models/qwen2.5-0.5b
python bench_score.py --model models/qwen2.5-0.5b --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — 생성 p50/p95, 피크 RSS, 파싱 실패율

### 8.18 C9 HuggingFaceTB/SmolLM2-360M-Instruct

- download_id: `HuggingFaceTB/SmolLM2-360M-Instruct`
- quantization: BF16 기본, INT8은 옵션
- run_command:
```powershell
huggingface-cli download HuggingFaceTB/SmolLM2-360M-Instruct --local-dir models/smollm2-360m
python bench_score.py --model models/smollm2-360m --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — 생성 p50/p95, 피크 RSS, 형식 준수율

### 8.19 C10 Qwen/Qwen3-0.6B

- download_id: `Qwen/Qwen3-0.6B`
- quantization: BF16 기본, INT8은 옵션
- run_command:
```powershell
huggingface-cli download Qwen/Qwen3-0.6B --local-dir models/qwen3-0.6b
python bench_score.py --model models/qwen3-0.6b --disable-thinking --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — thinking ON/OFF 각각 p50/p95, 피크 RSS

### 8.20 C11 meta-llama/Llama-Guard-3-1B

- download_id: `meta-llama/Llama-Guard-3-1B`
- quantization: BF16 기본, 카드 제공 quantized 변형은 별도 측정
- run_command:
```powershell
huggingface-cli download meta-llama/Llama-Guard-3-1B --local-dir models/llama-guard-3-1b
python bench_score.py --model models/llama-guard-3-1b --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — 20토큰 생성 p50/p95, 피크 RSS, 오탐/미탐

### 8.21 C12 ibm-granite/granite-guardian-3.0-2b

- download_id: `ibm-granite/granite-guardian-3.0-2b`
- quantization: BF16 기본, INT8은 옵션
- run_command:
```powershell
huggingface-cli download ibm-granite/granite-guardian-3.0-2b --local-dir models/granite-guardian-2b
python bench_score.py --model models/granite-guardian-2b --eval ko-eval.jsonl --concurrency 1
```
- measurement: `bench_score.py` — Yes/No 로그확률 p50/p95, 피크 RSS, F1

---

## 9. 미검증

이번 조사에서 확인하지 못한 항목이다. 완료 보고 전에 이 목록을 다시 확인한다.

1. **모든 후보의 한국어 정확도**: 공식 수치가 없다. 200행 라벨 세트를 만들지 않았다.
2. **C4/C5/C6/C7/C8/C9/C10/C11/C12의 CPU 지연**: 공식 수치가 없고 로컬 측정도 하지 않았다. §3.2는 추정이다.
3. **Laya의 이 PC 실측 지연**: 카드 수치는 T4 GPU 또는 벤더 CPU 기준이다. Ryzen 7 7735HS에서 재측정하지 않았다.
4. **Laya multilingual의 한국어 라우팅 정확도**: Router가 한국어를 multilingual로 보내는지는 코드상 그렇게 설계됐지만, 실제 한국어 입력으로 확인하지 않았다.
5. **Laya typed-decisions의 한국어 성능**: 다국어 주장이 없고 측정도 없다.
6. **C5/C6/C7의 한국어 페어 순위**: 영어 선호 데이터 모델이 한국어에서 어떤 순위를 내는지 모른다.
7. **C8/C10의 한국어 판정 프롬프트 준수율**: 형식 위반률, 파싱 실패율을 재지 않았다.
8. **C11/C12의 한국어 동작**: C11은 한국어 미지원, C12는 영어 전용이라고 카드가 명시한다. 우회 가능성은 시험하지 않았다.
9. **동시 5세션 부하**: 단일 호출만 추정했다. 서비스가 요청 대기열로 직렬화할 때의 p95를 재지 않았다.
10. **프롬프트 캐시 영향**: 시스템 프롬프트가 매 요청 바뀔 때 제공자 캐시가 얼마나 깨지는지 재지 않았다. 이 항목은 스코어러가 아니라 주입 설계의 비용이다.
11. **8B 모델의 INT8 품질**: 양자화 후 순위 품질과 지연을 재지 않았다.
12. **C12의 파라미터 수 불일치**: 이름은 2B, 카드 Model size는 3B다. 실제 체크포인트로 확인하지 않았다.
13. **라이선스 해석**: C6/C7/C11은 Llama community license다. Apache-2.0과 달리 재배포·명칭 의무가 있다. 법적 검토를 하지 않았다.

---

## 10. 권장

### 10.1 권장 3개

**1순위: Laya multilingual (C2) + Router, 필요 시 typed-decisions 파인튜닝 (C3)**

- 이유: 요구 기능(선택·점수·예/아니오·확률·기권·배치)을 한 모델에서 제공하는 유일한 후보다. Apache-2.0이고 CPU 실측치(193–464ms)가 공개돼 있으며, 100+ 언어와 다국어 벤치마크가 있다.
- 조건: **한국어 200~600행으로 온도 보정과 정확도 검증을 먼저 한다.** 카드 스스로 제로샷이 찍기 수준(0.362)이고 과신(ECE 0.466)이라고 밝힌다.
- 게이트: 한국어 검증에서 precision이 사전 합의 임계값(예: 0.8) 미만이거나 기권율이 30%를 넘으면 채택하지 않는다.
- English 루트(C1)는 한국어에 쓰지 않는다. 비라틴 문자 붕괴(크메르어 0.000/0.952)가 확인됐다.

**2순위: bge-reranker-v2-m3 (C4) — 1차 재랭커**

- 이유: 0.6B, Apache-2.0, 다국어. 생성이 없어 지연과 파싱 위험이 작다. FTS5+벡터로 뽑은 top-8의 관련도를 싸게 다시 정렬한다.
- 조건: 임계값은 한국어 검증 세트에서 정한다. "관련도"가 "주입 가치"와 같지 않으므로, C4는 후보를 버리는 용도가 아니라 순서를 정하는 용도로만 쓴다.
- 조합: C4로 top-8 → 상위 3개만 C2로 선택·기권.

**3순위(실험): Skywork-Reward-V2-Qwen3-0.6B (C5) — 페어와이즈 타이브레이커**

- 이유: 0.6B, Apache-2.0, 소형 리워드 모델 중 평균 70.9로 준수하다. C4가 순위를 못 가를 때 A/B 비교에 쓴다.
- 조건: 영어 중심 선호 데이터이므로 한국어 검증 전에는 운영에 넣지 않는다. 절대 컷오프가 아니라 두 후보의 상대 비교에만 쓴다.
- 탈락 기준: 한국어 페어에서 사람 라벨과 일치율이 0.6 미만이면 제거한다.

### 10.2 채택하지 않는 후보

| 후보 | 이유 |
|---|---|
| C6 Skywork 8B, C7 ArmoRM 8B | BF16 16GB로 13.1GB RAM에서 불가. INT8도 여유 없음 |
| C9 SmolLM2-360M | 영어 전용이라고 카드가 명시 |
| C11 Llama Guard 3-1B | 한국어 미지원. 안전 게이트가 필요하면 별도 과제 |
| C12 Granite Guardian 2B | 영어 전용. F1 0.67, ToxicChat 0.37로 게이트로도 약함 |
| C1 Laya English | 비라틴 문자에서 붕괴. 한국어에 부적합 |
| C8 Qwen2.5-0.5B | 판정자로 약함(MT-Bench 4.16). 생성·파싱 비용 추가 |
| C10 Qwen3-0.6B | thinking 기본 ON으로 비용 가변. 끄더라도 생성형이라 C1/C2보다 열위 |

### 10.3 결정 규칙

1. 먼저 C4로 top-8을 재랭킹한다(생성 없음, 지연 낮음).
2. 상위 3개만 C2에 넣어 `choice`(주입/보류)와 `score`(확신)를 받는다.
3. C2가 `abstain`이거나 확률이 보정 임계값 미만이면 주입하지 않는다. 기권은 실패가 아니라 "주입 0건"이다.
4. C4와 C2가 순위에서 엇갈리면 C5를 타이브레이커로 1회 호출한다.
5. 모든 판정은 저널에 모델명·버전·확률·기권 여부를 남겨 재구성 가능하게 한다.

### 10.4 신뢰도

- 1순위(C2+C3): 신뢰도 중간. 카드의 기능 일치와 CPU 실측치가 근거이며, 한국어 정확도가 미검증이라 상향하지 않는다.
- 2순위(C4): 신뢰도 중간. 다국어·비생성이라 지연 위험은 낮지만, 관련도가 주입 가치와 같지 않다.
- 3순위(C5): 신뢰도 낮음. 영어 중심 선호 데이터이고 한국어 페어 순위가 미검증이다.

### 10.5 다음 단계

- `ko-eval.jsonl` 200행을 먼저 만든다. 라벨은 사람이 붙인다.
- C2, C4, C5 세 모델만 §8 하네스로 측정한다. 8B와 게이트 모델은 이번 단계에서 제외한다.
- 측정 결과로 §9의 1·2·3·5·6·7번을 해소한 뒤, 설계 문서 Q6의 결정을 확정한다.
- C2 채택 시 온도 보정 파라미터와 임계값을 설정 파일이 아니라 저널 헤더에 기록해, 모델 교체 시 비교 가능하게 한다.

---

## 부록 A. 출처 목록

모두 2026-12-02에 직접 열어 확인한 URL이다.

| # | URL | 사용한 사실 |
|---|---|---|
| S1 | <https://huggingface.co/convaiinnovations/laya> | Laya 3개 체크포인트, Apache-2.0, 확률·기권·라우팅, CPU 193–464ms, 한계(제로샷 0.362, ECE 0.466, Banking77 0.425, 크메르어 0.000, noul #156, act_probability #185, unbound 71%) |
| S2 | <https://huggingface.co/BAAI/bge-reranker-v2-m3> | 0.6B, Apache-2.0, 다국어, 크로스 인코더 점수화, 512 토큰 예제 |
| S3 | <https://huggingface.co/Skywork/Skywork-Reward-V2-Qwen3-0.6B> | 0.6B, Apache-2.0, 평균 70.9, 16,384 토큰, system prompt 금지 |
| S4 | <https://huggingface.co/Skywork/Skywork-Reward-V2-Llama-3.1-8B> | 8B, Llama 3.1 라이선스, 평균 85.8, 2,600만 선호 쌍 |
| S5 | <https://huggingface.co/RLHFlow/ArmoRM-Llama3-8B-v0.1> | 8B, Llama 3, RewardBench 89.0, 19개 목적 |
| S6 | <https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct> | 0.49B, Apache-2.0, 29개 언어(한국어 명시) |
| S7 | <https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct> | 0.36B, Apache-2.0, 영어 전용, IFEval 41.0, MT-Bench 3.66, Qwen2.5-0.5B MT-Bench 4.16 |
| S8 | <https://huggingface.co/Qwen/Qwen3-0.6B> | 0.6B, Apache-2.0, 100+ 언어, thinking 기본 ON |
| S9 | <https://huggingface.co/meta-llama/Llama-Guard-3-1B> | 1B, Llama 3.2 라이선스, 8개 언어(한국어 없음), 출력 20토큰, 주입 취약 |
| S10 | <https://huggingface.co/ibm-granite/granite-guardian-3.0-2b> | 2B(카드 3B), Apache-2.0, 영어 전용, F1 0.67, groundedness/relevance |
| S11 | <https://arxiv.org/abs/2403.13787> | RewardBench, 리워드 모델의 거부·추론·지시 따르기 한계 |
| S12 | <https://github.com/NandhaKishorM/laya> | Laya 공식 코드·Router·재현 하네스, Apache-2.0 |
| S13 | <https://doi.org/10.20944/preprints202611.0781.v1> | Laya/Vega 논문(Preprints 2026) |
| S14 | <https://huggingface.co/convaiinnovations/laya-multilingual> | Laya multilingual 체크포인트 카드 |
| S15 | <https://github.com/FlagOpen/FlagEmbedding> | bge-reranker-v2-m3 사용법·모델 목록, MIT |
| S16 | <https://arxiv.org/abs/2507.01352> | Skywork-Reward-V2 논문, 0.6B 평균 70.9 |
| S17 | <https://github.com/SkyworkAI/Skywork-Reward-V2> | Skywork-Reward-V2 공식 코드·모델 목록 |
| S18 | <https://arxiv.org/abs/2406.12845> | ArmoRM 다목적 리워드·MoE 논문 |
| S19 | <https://github.com/RLHFlow/RLHF-Reward-Modeling> | ArmoRM 공식 코드 |
| S20 | <https://arxiv.org/abs/2412.15115> | Qwen2.5 기술 보고서, 0.5B Apache-2.0 |
| S21 | <https://arxiv.org/abs/2502.02737> | SmolLM2 논문(데이터 중심 학습) |
| S22 | <https://arxiv.org/abs/2505.09388> | Qwen3 기술 보고서, 0.6B·119개 언어 |
| S23 | <https://dev.meta.ai/llama/docs/model-cards-and-prompt-formats/llama-guard-3> | Llama Guard 3 모델 카드·프롬프트 형식 |
| S24 | <https://arxiv.org/abs/2412.07724> | Granite Guardian 논문, RAG 위험 판정 |
| S25 | <https://github.com/ibm-granite/granite-guardian> | Granite Guardian 공식 코드·모델 카드 |
