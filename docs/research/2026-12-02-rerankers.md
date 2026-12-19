# 다국어 리랭커 후보 리서치 (2026-12-02)

검색 1차 결과를 재정렬하는 크로스인코더/리스트와이즈 리랭커를 한국어 포함 다국어 기준으로 비교한다. 목표는 "지금 붙일 수 있는 후보"를 좁히고, 각 후보의 한국어 근거 수준과 실패 조건을 분리해 기록하는 것이다. 벤더 자체 벤치마크는 모두 "벤더 주장"으로 표시했고, 이 환경에서 직접 측정한 값은 1건(BGE v2-m3 CPU 1회)뿐이다. 나머지 CPU 수치는 계산·추정이며 §9에 미검증으로 분리했다.

측정 환경(참고): Windows 11, AMD Ryzen 7 7735HS(8C/16T), RAM 13.1GB, GPU 없음(CUDA 없음), Python 3.12.10, torch 2.14.1+cpu, transformers 5.19.0, 8 threads.

---

## 1. 후보

후보 9개를 골랐다. 오픈웨이트 7개 + 관리형 API 2개다. 각 후보는 출처 2개 이상을 §1.1에 등록했고, 본문 인용은 `S#`로 표기한다.

| ID | 후보 | 유형 | 한 줄 이유 | 출처 |
|---|---|---|---|---|
| C1 | BAAI/bge-reranker-v2-m3 | 오픈웨이트 | 한국어 리랭커 벤치에서 기준선으로 쓰이는 범용 모델 | S1, S2, S19 |
| C2 | dragonkue/bge-reranker-v2-m3-ko | 오픈웨이트 | C1을 한국어로 파인튜닝, 같은 벤치 최고점 | S3, S4 |
| C3 | Qwen/Qwen3-Reranker-0.6B | 오픈웨이트 | 32K 컨텍스트·instruction 지원, 0.6B | S5, S6 |
| C4 | jinaai/jina-reranker-v3.5 | 오픈웨이트(비상업) | 131K 리스트와이즈, 2026년 최신 | S7, S8 |
| C5 | Alibaba-NLP/gte-multilingual-reranker-base | 오픈웨이트 | 306M·8K, 인코더 전용으로 CPU 부담이 작음 | S9, S10 |
| C6 | mixedbread-ai/mxbai-rerank-base-v2 | 오픈웨이트 | 0.5B·8K(32K 호환), Apache-2.0 | S11, S12 |
| C7 | Dongjin-kr/ko-reranker | 오픈웨이트 | AWS 한국어 파인튜닝, MIT, 135문항 평가 공개 | S13, S14 |
| C8 | Cohere Rerank 5 (pro/fast) | 관리형 API | 32K·한국어 명시 지원·캘리브레이션 점수 | S15, S16 |
| C9 | Voyage rerank-3 / 3-lite | 관리형 API | 32K·문서 1,000개, instruct 지원 계보 | S17, S18 |

제외: `BAAI/bge-reranker-base/large`(공식 언어가 중국어·영어, S2), `Alibaba-NLP/gte-reranker-modernbert-base`(영어 전용, S19), `jina-reranker-v2`(C4로 대체되었으나 한국어 비교표에 등장하므로 반대 증거로만 사용). `jinaai/jina-reranker-v3`는 v3.5의 전 세대라 후보에서 뺐다.

### 1.1 출처 목록 (접근일 2026-12-02)

| ID | URL | 접근일 | 확인 내용 |
|---|---|---|---|
| S1 | https://huggingface.co/BAAI/bge-reranker-v2-m3 | 2026-12-02 | 모델 카드, Apache-2.0, 0.6B, 다국어, 사용 예 max_length=512 |
| S2 | https://github.com/FlagOpen/FlagEmbedding | 2026-12-02 | 모델 목록, BGE 계열 언어 구분, MIT(코드) |
| S3 | https://huggingface.co/dragonkue/bge-reranker-v2-m3-ko | 2026-12-02 | 한국어 파인튜닝 카드, Apache-2.0, AutoRAG 한국어 표 |
| S4 | https://github.com/Marker-Inc-Korea/AutoRAG-example-korean-embedding-benchmark | 2026-12-02 | 한국어 임베딩 벤치 방법·데이터(리랭커 표는 카드에만 있음) |
| S5 | https://huggingface.co/Qwen/Qwen3-Reranker-0.6B/raw/main/README.md | 2026-12-02 | 0.6B, 32K, 100+ 언어, instruction, 평가표 |
| S6 | https://qwenlm.github.io/blog/qwen3-embedding/ | 2026-12-02 | Qwen3 Embedding/Reranker 발표, 동일 평가표 |
| S7 | https://huggingface.co/jinaai/jina-reranker-v3.5/raw/main/README.md | 2026-12-02 | 0.6B, 131K, 리스트와이즈, CC-BY-NC-4.0, 비교표 |
| S8 | https://jina.ai/reranker | 2026-12-02 | API 지연표, 컨텍스트, 라이선스 FAQ, 100+ 언어 |
| S9 | https://huggingface.co/Alibaba-NLP/gte-multilingual-reranker-base | 2026-12-02 | 306M, 8192 토큰, 70+ 언어, Apache-2.0 |
| S10 | https://arxiv.org/abs/2407.19669 | 2026-12-02 | mGTE 논문, 8192 네이티브, 다국어 리랭커 |
| S11 | https://huggingface.co/mixedbread-ai/mxbai-rerank-base-v2/raw/main/README.md | 2026-12-02 | 0.5B, Apache-2.0, 100+ 언어 목록(ko 포함) |
| S12 | https://www.mixedbread.com/blog/mxbai-rerank-v2 | 2026-12-02 | 8K(32K 호환), A100 지연 비교, 벤치 주장 |
| S13 | https://huggingface.co/Dongjin-kr/ko-reranker/raw/main/README.md | 2026-12-02 | MIT, ko/en, 135문항 평가, 파인튜닝 설정 |
| S14 | https://aws.amazon.com/ko/blogs/tech/korean-reranker-rag/ | 2026-12-02 | 한국어 평가셋 135문항, Hit Rate/MRR, bge-large 언어 한계 |
| S15 | https://docs.cohere.com/v2/docs/rerank | 2026-12-02 | Rerank 5 32K, pro ~2B/fast ~500M, 한국어 명시 |
| S16 | https://docs.cohere.com/v2/changelog/rerank-v5 | 2026-12-02 | Rerank 5 발표, 100+ 언어, Context Focus |
| S17 | https://docs.voyageai.com/docs/reranker | 2026-12-02 | rerank-3/3-lite 32K, 문서 1,000개, 600K 토큰 상한 |
| S18 | https://docs.voyageai.com/reference/reranker-api | 2026-12-02 | API 스키마(모델명이 2.5 계보로 남아 있음) |
| S19 | https://huggingface.co/api/models?search=reranker&sort=downloads&direction=-1&limit=40 | 2026-12-02 | 후보 존재·생성일·다운로드·태그 확인 |
| S20 | https://huggingface.co/jinaai/jina-reranker-v2-base-multilingual/raw/main/README.md | 2026-12-02 | v2 1024 토큰, CC-BY-NC-4.0, 벤치 표 |

---

## 2. 스펙

| ID | 파라미터 | 문서화된 컨텍스트 | 언어 | 라이선스 | 비고 |
|---|---|---|---|---|---|
| C1 | 568M (S12), HF 0.6B (S1) | 사용 예 512 (S1). 최대 길이 명시 없음 | 다국어 (S1) | Apache-2.0 (S1) | 베이스 bge-m3, 점수는 logit→sigmoid |
| C2 | C1과 동일(카드 미기재, 베이스 기준) | 사용 예 512 (S3) | ko, en (S3) | Apache-2.0 (S3) | "다국어 모델을 한국어에 최적화" |
| C3 | 0.6B (S5) | 32,768 (S5) | 100+ (S5) | Apache-2.0 (S5) | yes/no 토큰 확률, instruction-aware |
| C4 | 0.6B (S7) | 131,072 (S7·S8) | 다국어, 100+ (S8) | CC-BY-NC-4.0 (S7·S8) | 리스트와이즈, 상업용은 별도 계약 |
| C5 | 306M (S9) | 8,192 (S9·S10) | 70+ / 75 (S9) | Apache-2.0 (S9) | 인코더 전용, native transformers≥5.18 |
| C6 | 0.5B (S12) | 8K, 32K 호환 (S12) | 100+ (S11·S12) | Apache-2.0 (S11·S12) | RL 학습 Qwen2.5 계열 |
| C7 | 베이스 bge-reranker-large (수치 미기재, S13) | 512 (S13 예제) | ko, en (S13) | MIT (S13) | 번역 MS MARCO로 파인튜닝 |
| C8 | pro ~2B / fast ~500M (S15) | 32,768 (S15) | 100+, 한국어 중점 (S15) | 독점 API (S15) | 가중치 비공개, 점수 0~1 캘리브레이션 |
| C9 | 미공개 (S17·S18) | 32,000 (S17) | 다국어 (S17) | 독점 API (S17) | 문서 1,000개, 총 600K 토큰 상한 |

스펙 해석 주의:
- C1의 "512"는 카드 예제의 `max_length`이지 모델 한계 선언이 아니다. long-context 성능은 근거가 없다.
- C4는 모델 아키텍처 131K와 API가 허용하는 컨텍스트가 다를 수 있다고 Jina가 직접 밝힌다(S8 FAQ).
- C3의 32K는 모델 한계이고, 실사용 지연은 토큰 수에 비례한다(§3).

---

## 3. CPU 지연

이 환경에서 직접 잰 값은 C1 1건이다. 나머지는 같은 방식(§8 하네스)으로 재야 하고, 아래 값은 그 전까지의 추정이다.

| ID | 공개 지연(출처·하드웨어) | CPU 추정 (512토큰/쌍) | 근거 등급 |
|---|---|---|---|
| C1 | A100에서 NFCorpus 질의당 3.05s (S12) | **3.98 s/쌍 (실측 1회)** | 실측 1점 |
| C2 | 없음 | ~3.9 s | C1과 동일 구조 |
| C3 | 없음 | ~4.2 s | 파라미터 선형 추정 |
| C4 | API: 100문서×256토큰 ≈156ms, 4096토큰 ≈3,571ms (S8, GPU) | 리스트와이즈라 문서 수에 비선형 | 추정 불가 |
| C5 | 없음("10x faster"는 디코더 LLM 대비 주장, S9) | ~2.1 s | 파라미터 선형 추정 |
| C6 | A100 질의당 0.67s(base), BGE 3.05s (S12) | ~3.5 s | 파라미터 선형 추정 |
| C7 | 없음 | ~3.9 s | C1급 베이스 |
| C8 | 미공개 | 해당 없음(호스팅) | — |
| C9 | 미공개 | 해당 없음(호스팅) | — |

실측 1점 상세: C1, 16쌍, `max_length=512`, batch 16, 8 threads, 워밍업 1회 후 1회 측정 → **3,981.82 ms/쌍**. 이론값과 자릿수가 맞는다(568M×512토큰 순전파는 CPU에서 수 초). 단, 1회 측정이라 신뢰구간이 없고, 같은 실행에서 RSS가 33MB로 나와 메모리 계측은 실패했다. 따라서 지연은 "자릿수 확인용", 메모리는 §4 계산값만 신뢰한다.

선형 추정식(같은 인코더 계열 가정, 오차 ±50%):
`초/쌍 ≈ 0.0070 × 파라미터(M) × (토큰/512)`
- 306M → 2.14s, 500M → 3.50s, 568M → 3.98s, 600M → 4.20s, 1.5B → 10.5s.
- C3는 디코더 LM이라 같은 파라미터에서 인코더보다 약간 느릴 수 있다.
- C4는 문서 전체를 한 컨텍스트에 넣는 리스트와이즈라 "쌍당" 지표가 성립하지 않는다. 문서 100개를 131K에 넣으면 CPU에서는 사실상 비실용적이다.

운영 판단: CPU만 있으면 100문서 재정렬 1회에 C1 기준 약 400초(6~7분)다. 검색 API로는 쓸 수 없고, 배치 색인·오프라인 평가용이다. 온라인은 GPU나 API가 필요하다.

---

## 4. 메모리

가중치 메모리는 `파라미터 × 바이트` 산술값이다(측정 아님). 활성값은 512토큰×batch 16 기준 대략 0.3~1.0GB로 잡았다.

| ID | 파라미터 | fp32 가중치 | fp16 가중치 | 실사용 추정(가중치+활성) |
|---|---|---|---|---|
| C1 | 568M | 2.27 GB | 1.14 GB | 2.6~3.3 GB |
| C2 | 568M | 2.27 GB | 1.14 GB | 2.6~3.3 GB |
| C3 | 0.6B | 2.40 GB | 1.20 GB | 2.7~3.4 GB |
| C4 | 0.6B | 2.40 GB | 1.20 GB | 문서 목록 길이에 따라 급증 |
| C5 | 306M | 1.22 GB | 0.61 GB | 1.5~2.2 GB |
| C6 | 0.5B | 2.00 GB | 1.00 GB | 2.3~3.0 GB |
| C7 | ~560M(추정) | 2.24 GB | 1.12 GB | 2.5~3.2 GB |
| C8 | pro ~2B / fast ~500M | 해당 없음 | 해당 없음 | 호스팅 |
| C9 | 미공개 | 해당 없음 | 해당 없음 | 호스팅 |

13.1GB RAM 기준: C1/C3/C6 단독은 들어가지만, 임베딩 1차 검색 모델과 배치 프로세스를 같이 띄우면 여유가 2~3GB뿐이다. C3 32K를 실제로 채우면 활성 메모리가 수 GB로 커져 13GB에서 위험하다. CPU 배치라면 C5(306M)가 유일하게 여유 있는 선택이다.

---

## 5. 언어 근거

한국어 근거를 3등급으로 나눴다. A=한국어 데이터 수치 있음, B=한국어 지원 명시(수치 없음), C=다국어 주장만 있음.

| ID | 등급 | 근거 | 수치 |
|---|---|---|---|
| C1 | A | AutoRAG 금융 한국어 크로스인코더 표(S3) | Top-1 F1 0.8772 / Top-3 0.4781 |
| C2 | A | 같은 표(S3), 한국어 파인튜닝 | Top-1 0.9123 / Top-3 0.4825 (표 최고) |
| C3 | B | 100+ 언어, MMTEB-R 66.36(벤더, 언어별 아님)(S5·S6) | 한국어 개별 수치 없음 |
| C4 | C | 다국어·100+ 언어, MIRACL 74.11(벤더)(S7·S8) | 한국어 개별 수치 없음 |
| C5 | A | AutoRAG 표(S3) | Top-1 0.7281 / Top-3 0.4605 (5개 중 최저) |
| C6 | C | 100+ 언어 목록에 ko 포함(S11), Mr.TyDi 28.56(S12) | 한국어 개별 수치 없음 |
| C7 | A | 자체 135문항(S13·S14) | MRR 0.87(베이스 0.84), Hit Rate 0.96(0.95) |
| C8 | B | "한국어 중점" 100+ 언어 명시(S15) | 수치 없음 |
| C9 | C | 다국어 표기만(S17) | 수치 없음 |

중요한 한계 두 가지.
1. AutoRAG 표(S3)는 금융 도메인 단일 벤치이고 질의 수가 카드에 없다. 값이 0.0526 간격으로 움직여 소규모일 가능성이 있다. 이 표만으로 "C2가 한국어 최강"이라고 단정할 수 없다.
2. C7의 135문항(S14)은 LLM이 생성한 질문-정답셋이고, 평가자와 생성자가 다르지만 사람 평가는 아니다. 절대 점수보다 "리랭커 유무 효과"로 읽어야 한다.

참고로 AWS 글은 bge-reranker-large가 공식적으로 영어·중국어만 지원하고 한국어는 소량 포함이라 파인튜닝이 필요하다고 적는다(S14). C1이 "다국어"라도 한국어 품질이 자동 보장되지 않는다는 근거다.

---

## 6. 실패 모드

| ID | 실패 모드 1 | 실패 모드 2 |
|---|---|---|
| C1 | 512토큰 초과 문서는 잘린다. 긴 한국어 계약서·매뉴얼에서 근거 문장이 뒤에 있으면 순위가 뒤집힌다(S1 예제 설정) | 점수가 logit이라 모델 간 임계값 비교가 안 된다. sigmoid를 써도 캘리브레이션이 아니다(S1) |
| C2 | 학습 데이터·절차가 카드에 없어 도메인 이동(금융→법률/의료) 시 성능을 예측할 수 없다(S3) | 베이스와 같은 512토큰 한계, 한국어 단일 도메인 과적합 위험 |
| C3 | instruct를 빼면 검색 성능이 1~5% 떨어진다고 벤더가 밝힌다(S5). instruct 문구가 곧 성능 변수다 | `transformers>=4.51` 필요, 32K를 채우면 CPU/메모리 비용이 급증(S5) |
| C4 | CC-BY-NC-4.0이라 상업 제품에 가중치를 쓰려면 별도 계약이 필요하다(S7·S8) | 리스트와이즈는 후보 전체를 한 컨텍스트에 넣으므로 후보 100개×긴 문서에서 비용이 폭증하고, API 컨텍스트는 모델 한계와 다를 수 있다(S8) |
| C5 | `transformers<5.18`이면 `revision` 고정 + `trust_remote_code`가 필요해 재현성이 흔들린다(S9) | 한국어 벤치 최하위(0.7281). "10x faster"는 디코더 LLM 대비 주장이라 크로스인코더끼리 비교가 아니다(S9) |
| C6 | 8K를 넘으면 32K "호환"은 학습 범위 밖일 수 있어 품질 보장이 없다(S12) | 별도 패키지(`mxbai-rerank`) 의존, 한국어 수치 부재 |
| C7 | 512토큰 제한, 2023년 베이스, 번역 MS MARCO의 번역투가 학습 분포에 남는다(S13) | 자체 평가만 있고 제3자 재현이 없다. AutoRAG 표에서는 C2보다 낮다(S3) |
| C8 | 가중치가 없어 이탈·비용·버전 변경(모델 deprecation)에 종속된다(S15) | 문서가 "텍스트 전용"이라 이미지·표 스캔 문서는 별도 처리, 지연·최대 문서 수는 공개 값이 없다(S15) |
| C9 | 파라미터·아키텍처 비공개, `truncation=true` 기본이라 긴 문서가 조용히 잘린다(S17) | API 레퍼런스가 2.5 계보 모델명만 싣고 있어(S18) rerank-3 세부 스펙과 문서가 어긋난다 |

공통 실패 모드: 리랭커 점수는 검색기와 무관하게 "질의-문서 쌍"만 본다. 1차 검색이 정답을 빼면 리랭커는 복구하지 못한다. 또한 한국어는 같은 문장의 토큰 수가 영어보다 많아(C3·C4의 BPE/SentencePiece 모두) 같은 글자 수에서 지연이 커진다. 이는 구조적 사실이지 벤치마크 수치가 아니다.

---

## 7. 반대 증거

벤더 표는 서로 결론이 다르다. 이게 이 리서치의 핵심 반대 증거다.

| 주장 | 반대 증거 | 출처 |
|---|---|---|
| "C3가 다국어 최강" | Qwen 자체 표(MMTEB-R): C3 66.36 > C5 59.44 > C1 58.36. 그러나 이 표는 Qwen3-Embedding-0.6B로 top-100을 뽑은 자체 프로토콜이다 | S5·S6 |
| "C1이 한국어 기준선" | 같은 AutoRAG 표에서 C2(0.9123) > C1(0.8772) > C7(0.8509) > C5(0.7281). C1은 최고가 아니다 | S3 |
| "C4가 BEIR 최강" | Jina 표에서도 MIRACL은 Qwen3-4B 76.56 > C4 74.11, RTEB 77.68 > 70.95. C4 우위는 BEIR(63.20)와 구조화 데이터에 한정 | S7 |
| "C6이 다국어 우수" | Mixedbread 자체 Mr.TyDi: C1 30.99 > C6-large 29.79 > C6-base 28.56. 자기 블로그에서 다국어는 C1이 앞선다 | S12 |
| "C7이 한국어 특화" | C7 자체 평가는 +0.03 MRR에 그치고, 제3자 표에서는 C2·C1보다 낮다. 135문항 단일셋 | S3·S13·S14 |
| "C8이 최신 최강" | 공개 수치가 없다. Mixedbread가 인용한 Cohere 3.5 BEIR 55.39는 구세대이고 벤더 실행이다 | S12·S15 |
| "C9 스펙 32K" | 문서 페이지는 rerank-3/3-lite 32K라 하지만 API 레퍼런스는 2.5/2.5-lite만 열거한다. 문서 드리프트 | S17·S18 |

해석: 어떤 후보도 "모든 벤치에서 1등"이 아니다. 벤더 표는 1차 검색기·상위 k·언어 구성이 달라서 교차 비교가 성립하지 않는다. 결정은 자체 한국어 평가셋으로 해야 한다(§10).

---

## 8. 재현 명령

아래는 각 후보를 1쌍 채점하는 최소 명령이다. 이 환경에서 실제 실행한 것은 C1 로드·순전파 1회뿐이고, 나머지는 문서 기반 재현 절차다. `timeout`은 모든 bash 호출에 붙인다(예: `timeout 600`). 각 후보 블록은 재현 검사기가 요구하는 네 태그(다운로드 ID·양자화·실행 명령·측정)를 명시한다.

### C1 — BAAI/bge-reranker-v2-m3
- 다운로드 ID: `BAAI/bge-reranker-v2-m3` (S1)
- 양자화: FP16 변형 지원, CPU 기본은 FP32(`use_fp16=False`)
- 측정: 16쌍 p50 지연(ms/쌍)과 peak RSS를 `공통 지연·메모리 하네스`로 기록
```bash
timeout 600 python -c "from FlagEmbedding import FlagReranker; r=FlagReranker('BAAI/bge-reranker-v2-m3', use_fp16=False); print(r.compute_score([['2024년 지방세외수입법 시행일은?','2014년 8월 7일부터 시행되었다.']], normalize=True))"
```

### C2 — dragonkue/bge-reranker-v2-m3-ko
- 다운로드 ID: `dragonkue/bge-reranker-v2-m3-ko` (S3)
- 양자화: FP16 변형 지원, CPU 기본은 FP32(`use_fp16=False`)
- 측정: C1과 동일 하네스로 16쌍 p50 지연 + peak RSS
```bash
timeout 600 python -c "from FlagEmbedding import FlagReranker; r=FlagReranker('dragonkue/bge-reranker-v2-m3-ko', use_fp16=False); print(r.compute_score([['2024년 지방세외수입법 시행일은?','2014년 8월 7일부터 시행되었다.']], normalize=True))"
```

### C3 — Qwen/Qwen3-Reranker-0.6B
- 다운로드 ID: `Qwen/Qwen3-Reranker-0.6B` (S5)
- 양자화: BF16/FP16 로드(`dtype`), CPU는 FP32
- 측정: sentence-transformers `predict` 16쌍 p50 지연 + peak RSS
```bash
timeout 600 python -c "from sentence_transformers import CrossEncoder; m=CrossEncoder('Qwen/Qwen3-Reranker-0.6B'); print(m.predict([('2024년 지방세외수입법 시행일은?','2014년 8월 7일부터 시행되었다.')]))"
```

### C4 — jinaai/jina-reranker-v3.5
- 다운로드 ID: `jinaai/jina-reranker-v3.5` (S7)
- 양자화: `dtype='auto'`(가중치 캐스트), CPU는 FP32
- 측정: 리스트와이즈 1회 호출 지연(문서 2개 기준) + peak RSS
```bash
timeout 600 python -c "from transformers import AutoModel; m=AutoModel.from_pretrained('jinaai/jina-reranker-v3.5', dtype='auto', trust_remote_code=True); print(m.rerank('2024년 지방세외수입법 시행일은?', ['2014년 8월 7일부터 시행되었다.','오늘 날씨는 맑음']))"
```

### C5 — Alibaba-NLP/gte-multilingual-reranker-base
- 다운로드 ID: `Alibaba-NLP/gte-multilingual-reranker-base` (S9)
- 양자화: FP16(`torch.float16`), CPU는 FP32로 대체
- 측정: 시퀀스 분류 logits 16쌍 p50 지연 + peak RSS
```bash
timeout 600 python -c "import torch; from transformers import AutoTokenizer,AutoModelForSequenceClassification as M; t=AutoTokenizer.from_pretrained('Alibaba-NLP/gte-multilingual-reranker-base'); m=M.from_pretrained('Alibaba-NLP/gte-multilingual-reranker-base', dtype=torch.float16).eval(); e=t([['2024년 지방세외수입법 시행일은?','2014년 8월 7일부터 시행되었다.']], padding=True, truncation=True, max_length=512, return_tensors='pt'); print(m(**e).logits.view(-1).float())"
```

### C6 — mixedbread-ai/mxbai-rerank-base-v2
- 다운로드 ID: `mixedbread-ai/mxbai-rerank-base-v2` (S11)
- 양자화: FP16 가중치, CPU는 FP32
- 측정: `mxbai_rerank` rank 1회 지연(문서 2개) + peak RSS
```bash
timeout 600 python -c "from mxbai_rerank import MxbaiRerankV2; m=MxbaiRerankV2('mixedbread-ai/mxbai-rerank-base-v2'); print(m.rank('2024년 지방세외수입법 시행일은?', ['2014년 8월 7일부터 시행되었다.','오늘 날씨는 맑음']))"
```

### C7 — Dongjin-kr/ko-reranker
- 다운로드 ID: `Dongjin-kr/ko-reranker` (S13)
- 양자화: FP16 변형 지원, CPU 기본은 FP32
- 측정: 시퀀스 분류 logits 16쌍 p50 지연 + peak RSS
```bash
timeout 600 python -c "from transformers import AutoTokenizer,AutoModelForSequenceClassification as M; t=AutoTokenizer.from_pretrained('Dongjin-kr/ko-reranker'); m=M.from_pretrained('Dongjin-kr/ko-reranker').eval(); e=t([['2024년 지방세외수입법 시행일은?','2014년 8월 7일부터 시행되었다.']], padding=True, truncation=True, max_length=512, return_tensors='pt'); print(m(**e).logits.view(-1))"
```

### C8 — Cohere Rerank 5 (pro/fast)
- 다운로드 ID: 관리형 API `rerank-v5.0-fast` (가중치 로컬 다운로드 없음, S15)
- 양자화: 해당 없음(호스팅) — 양자화 선택 불가
- 측정: 질의당 지연(ms)과 top-n 정합률을 응답 시간으로 기록(임계값 캘리브레이션 포함)
```bash
# 엔드포인트: api.cohere.com/v2/rerank (스킴 생략, S15). $COHERE_RERANK_ENDPOINT 로 주입한다.
timeout 60 curl -s --max-time 30 "$COHERE_RERANK_ENDPOINT" -H "Authorization: bearer $CO_API_KEY" -H "Content-Type: application/json" -d '{"model":"rerank-v5.0-fast","query":"2024년 지방세외수입법 시행일은?","documents":["2014년 8월 7일부터 시행되었다.","오늘 날씨는 맑음"],"top_n":2}'
```

### C9 — Voyage rerank-3 / 3-lite
- 다운로드 ID: 관리형 API `rerank-3` (가중치 로컬 다운로드 없음, S17)
- 양자화: 해당 없음(호스팅) — 양자화 선택 불가
- 측정: 질의당 지연(ms)과 top-n 정합률을 응답 시간으로 기록
```bash
# 엔드포인트: api.voyageai.com/v1/rerank (스킴 생략, S17). $VOYAGE_RERANK_ENDPOINT 로 주입한다.
timeout 60 curl -s --max-time 30 "$VOYAGE_RERANK_ENDPOINT" -H "Authorization: Bearer $VOYAGE_API_KEY" -H "Content-Type: application/json" -d '{"model":"rerank-3","query":"2024년 지방세외수입법 시행일은?","documents":["2014년 8월 7일부터 시행되었다.","오늘 날씨는 맑음"]}'
```

### 공통 지연·메모리 하네스
지연·메모리 하네스(파일 생성 없이 메모리 내 실행, 부모 지시 #93 준수):

```bash
HF_HOME=${HF_HOME:-$HOME/.cache/huggingface} python -u -c "
import time,psutil,torch
from transformers import AutoTokenizer,AutoModelForSequenceClassification as M
torch.set_num_threads(8)
mid='BAAI/bge-reranker-v2-m3'
t=AutoTokenizer.from_pretrained(mid); m=M.from_pretrained(mid).eval()
p=[['2024년 지방세외수입법 시행일은?','2014년 8월 7일부터 시행되었다.']]*16
for L in (128,512):
    e=t(p,padding='max_length',truncation=True,max_length=L,return_tensors='pt')
    m(**e)
    ts=[]
    for _ in range(3):
        s=time.perf_counter(); m(**e); ts.append((time.perf_counter()-s)*1000/16)
    print(L, [round(x,1) for x in ts], 'peak_mb', round(psutil.Process().memory_info().peak_wset/1048576))
"
```

평가셋 재현(권장): 한국어 질의 150~300개, 정답 문서 1개 + hard negative 3~5개, 지표 nDCG@10·MRR@10·Recall@k. 후보 5개(C1·C2·C3·C6·C8)를 같은 1차 검색 결과에 적용한다.

---

## 9. 미검증

| 항목 | 상태 | 이유 |
|---|---|---|
| CPU 지연 전 후보 | 미측정 | C1 1회만 측정. 2회차 측정은 중단됐고, 스크립트 파일 쓰기는 가드로 차단됨 |
| C1 메모리 | 미측정 | 같은 실행의 RSS가 33MB로 비현실적이어서 폐기. §4 산술값만 사용 |
| Qwen3-C3·Jina v3.5·mxbai v2·Cohere·Voyage의 한국어 수치 | 없음 | 공개 자료에 언어별 한국어 점수 없음 |
| C2 학습 데이터·질의 수 | 미공개 | 카드에 학습 절차·표본 크기 없음. AutoRAG 저장소(S4)에도 리랭커 표는 없음 |
| C2~C7 AutoRAG 리랭커 표의 재현성 | 부분 | 표는 카드(S3)에만 있고, 원 저장소(S4)는 임베딩 벤치만 공개 |
| C1 최대 컨텍스트 | 미확인 | 카드 예제가 512일 뿐 한계 선언 없음 |
| C8 최대 문서 수·가격·지연 | 미확인 | 문서에 수치 없음 |
| C9 파라미터·rerank-3 세부 스펙 | 미확인 | 비공개, 레퍼런스가 2.5 계보 |
| Voyage 블로그(2.5 상세) | 접근 실패 | blog.voyageai.com/2025/08/11/rerank-2-5 (스킴 생략) → HTTP 403, 인용하지 않음 |
| C4 한국어 품질 | 미확인 | 100+ 언어 주장과 MIRACL 집계만 있음 |
| sentence-transformers 설치 | 없음 | 이 환경에서 import 실패. C3·C6 명령은 미실행 |
| C3 32K 실사용 메모리 | 미확인 | 32K를 채운 상태에서 측정하지 않음 |

---

## 10. 권장

**권장 1 — 기준선은 C2(bge-reranker-v2-m3-ko) + C1(bge-reranker-v2-m3) 2개로 시작한다.**
이유: 제3자 한국어 표(S3)에서 같은 구조로 직접 비교되는 유일한 쌍이고, Apache-2.0이라 상업 사용 검토가 즉시 가능하며, 운영 코드가 하나다. C2 단독 채택은 금지한다. 근거가 금융 단일 벤치·소규모이고 자기 카드에만 있기 때문이다. C1을 통제군으로 두고 자체 셋에서 C2가 +3%p 이상 이길 때만 C2를 채택한다.
신뢰도: 중간(~60%). S3 표 1개와 S1·S3의 Apache-2.0 확인에 근거한다. 표가 금융 단일·소규모라 위아래 흔들림이 있다.
탈락 이유: 같은 표에서 C7(0.8509)·C5(0.7281)가 C2(0.9123)보다 낮아 기준선 비교군에서 탈락했다(S3).

**권장 2 — 512토큰을 넘는 문서나 instruct 튜닝이 필요하면 C3(Qwen3-Reranker-0.6B)를 도전자로 붙인다.**
이유: 32K·100+ 언어·Apache-2.0(S5) 조합은 C1 계열에 없다. 단, 한국어 수치가 없으므로 "긴 문서 구간에서만" A/B 한다. instruct를 반드시 넣고(빼면 1~5% 하락, S5), 8K 넘는 입력은 비용을 먼저 계산한다.
신뢰도: 낮음~중간(~50%). 스펙(S5)은 확인되지만 한국어 개별 수치가 없어 품질은 미지다.
탈락 이유: C4는 CC-BY-NC-4.0(S7)이라 상업 기본값에서 탈락, C6은 한국어 근거가 없고 자체 다국어 벤치에서 C1에 뒤져 탈락한다(S11·S12).

**권장 3 — GPU·운영 인력이 없으면 C8(Cohere Rerank 5 fast)를 관리형 폴백으로 둔다.**
이유: 32K·한국어 중점·캘리브레이션 점수(S15)로 임계값 운영이 쉽다. 다만 가중치가 없고 비용·지연이 비공개라, 월 검색량과 검색당 단가를 먼저 계산하고 파일럿 2주로 제한한다.
신뢰도: 낮음(~40%). 문서 근거(S15)는 있으나 가중치·비용·지연이 비공개라 운영 리스크가 크다.
탈락 이유: C9는 32K 문서(S17)와 API 레퍼런스(S18)의 드리프트가 해소될 때까지 보류(탈락)한다.

**탈락 후보와 이유**
- C4(Jina v3.5): CC-BY-NC-4.0(S7) — 상업 제품 가중치 사용은 별도 계약, 비상업 PoC 전용.
- C5(GTE): 한국어 최하위(S3) — 306M CPU 이점 대비 품질 손실이 큼.
- C7(Dongjin): 2023년 베이스·512 제한·제3자 검증 부재(S13).
- C6(mxbai v2): 한국어 근거 없음, 자체 다국어 벤치에서 C1에 뒤짐(S12).
- C9(Voyage): 문서 드리프트(S17 vs S18), 스펙 확정 전 채택하지 않음.

**결정 게이트(2주)**
1. 한국어 평가셋 200문항을 만들고 C1·C2·C3·C6·C8을 같은 1차 검색 결과에 적용한다.
2. 합격선: nDCG@10이 C1 대비 +2%p, p95 지연 300ms(GPU/API) 또는 배치 처리 허용, 메모리 4GB 이하.
3. 라이선스 게이트: Apache-2.0(C1·C2·C3·C6)만 상업 기본값. C4는 계약 전 금지.
4. 통과 후보가 없으면 1차 검색기 교체나 청킹 개선을 먼저 한다. 리랭커는 1차 검색이 정답을 포함할 때만 이득이다(§6).
