# 결정 모델 후보 리서치 — 경험 선택용 로컬 모델 (2026-12-02)

목적: 경험 라이브러리에서 하나의 경험(또는 경로)을 고르는 로컬 결정 모델 후보를 조사한다. Laya는 후보 중 하나이며 기준선이 아니다.
범위: CPU 전용, 오프라인, 한국어+영어 혼용, 후보 8~50개 규모의 단일 선택 + 기권(abstain).
방법: `webfetch`를 우선 사용하고 `websearch`를 보조로 사용했다. 아래 URL은 본문을 실제로 받은 것만 적었다. 수치는 출처에 적힌 값과 산술 계산을 구분해 표기했다.
접근일: 모든 URL 접근일은 **2026-12-02**이다.

---

## 1. 후보

후보 **12개**를 조사했다. 각 후보에 모델 카드/저장소/논문 URL을 2개 이상 붙였고, 기권과 보정 지원을 명시했다.

### 요약표

| # | 후보 | 유형 | 기권 | 보정 | 공개된 CPU 지연 | 라이선스 |
|---|---|---|---|---|---|---|
| 1 | Laya | 인코더 결정 모델 (421M/322M) | 있음 (abstain/conformal/route) | 있음 (RLCD + 온도 재적합) | 193~464 ms/요청(사전 로드), INT8 15.6 ms | Apache-2.0 |
| 2 | GLiNER2.5-Decide | 인코더 결정 모델 (340M) | 명시 없음(임계값) | 확률·confidence 출력, 보정 명시 없음 | 167.3 ms p50 (48 vCPU) | Apache-2.0 |
| 3 | Semantic Router IndexedRouter | 임베딩 유사도 라우터 | 임계값 + `fit()` 보정 | 있음 (fit 후 오차 ≤0.06) | 3 ms p50 (FastEmbed) | MIT 계열(저장소) |
| 4 | SetFit | few-shot 문장 임베딩 + 선형 헤드 | 없음(임계값 구현) | 확률 출력, 별도 보정 필요 | 공개값 없음 | Apache-2.0 |
| 5 | fastText supervised | n-gram 선형 분류기 | 없음(임계값 구현) | softmax(과신 경향) | 공개값 없음(처리량만) | MIT |
| 6 | sklearn TF-IDF + LogisticRegression | 희소 특징 선형 분류 | 없음(임계값 구현) | `CalibratedClassifierCV`로 가능 | 공개값 없음 | BSD-3 |
| 7 | Zero-shot NLI (DeBERTa-v3) | 함의(entailment) 기반 0-shot | 임계값으로 가능 | 확률 출력, 보정 없음 | 공개값 없음(A100 처리량만) | MIT(모델별 상이) |
| 8 | Fine-tuned ModernBERT | 지도 인코더 분류 | 없음(임계값 구현) | 확률 출력, 온도 조정 가능 | 공개값 없음 | Apache-2.0 |
| 9 | SBERT kNN (all-MiniLM-L6-v2) | 임베딩 최근접 이웃 | 거리 임계값으로 가능 | 없음(거리→확률 변환 필요) | 공개값 없음 | Apache-2.0 |
| 10 | RouteLLM (mf/bert) | 선호 데이터 라우터 | 임계값 α | 있음(승률 확률) | 공개값 없음 | Apache-2.0(저장소) |
| 11 | LightGBM | 특징 기반 그래디언트 부스팅 | 없음(임계값 구현) | isotonic/Platt로 가능 | 공개값 없음 | MIT |
| 12 | MAPIE | 보정·기권 레이어(모델 아님) | 있음 (conformal prediction set) | 있음 (top-label/Venn-ABERS) | 래퍼 오버헤드(미측정) | BSD-3 |

### 1.1 Laya

- 유형: 비자기회귀(non-autoregressive) 인코더 결정 모델. ModernBERT-large 421M(영어), mmBERT-base 322M(다국어), 421M(typed-decisions). 옵션마다 `[MASK]` 점수를 매기고 한 번의 forward pass로 답한다.
- URL:
  - https://huggingface.co/convaiinnovations/laya — 접근 2026-12-02
  - https://github.com/NandhaKishorM/laya — 접근 2026-12-02
  - https://laya.tools/guides/run-laya-locally — 접근 2026-12-02
  - https://nandhakishorm.github.io/laya/routing/ — 접근 2026-12-02
- 기권: `abstain`(설정 위험률 10% 기본), `prediction_set`(conformal, alpha 0.10), `unbound`(분포 밖 신호), `route`(auto/review). 게이트는 신뢰도 숫자가 아니라 `route`로 하라고 문서가 말한다.
- 보정: RLCD(proper scoring rule 강화학습)로 학습했지만 출하 상태는 과신한다. 영어 ECE 0.466→0.081, 다국어 0.314→0.106(질문 유형·옵션 수별 온도 재적합). 자체 데이터로 재적합하라고 명시되어 있다.
- 적합: 라벨이 정해진 N지선다, 다국어 라우팅, 단일 패스. zero-shot 결정 엔진으로는 부적합(아래 7절).

### 1.2 GLiNER2.5-Decide

- 유형: DeBERTa-v3-large 기반 340M 스키마 조건부 결정 모델. 호출 시 라벨 집합을 주면 단일 forward pass로 분류·추출·제약 디코딩을 수행한다.
- URL:
  - https://huggingface.co/fastino/GLiNER2.5-Decide — 접근 2026-12-02
  - https://fastino.ai/blog/gliner-2-5-decide-open-weight-decision-model — 접근 2026-12-02
  - https://jev101.org/guides/gliner-decide-vs-jev-guide — 접근 2026-12-02
- 기권: 모델 카드에 `abstain` 플래그가 없다. 라벨 집합에 `other`/`unknown`을 넣거나 임계값으로 흉내 내야 한다.
- 보정: 확률과 confidence를 출력하지만 보정 절차·ECE는 공개되지 않았다. vendor 벤치마크는 exact-match 정확도만 보고한다.
- 적합: 영어 운영 결정(의도·큐·긴급도), 다중 헤드 동시 채점, 제약 있는 조합. 한국어는 multi 변형(287M)이 있으나 검증되지 않았다.

### 1.3 Semantic Router IndexedRouter

- 유형: 질의와 경로 발화(utterance)를 임베딩 공간에서 비교하는 라우터. FastEmbed로 CPU에서 양자화 ONNX를 돌린다. `DecisionRouter`는 외부 결정 모델을 부르는 별도 경로다.
- URL:
  - https://github.com/aurelio-labs/semantic-router/ — 접근 2026-12-02
  - https://docs.aurelio.ai/docs/semantic-router/v1/user-guide/concepts/benchmarks — 접근 2026-12-02
  - https://docs.aurelio.ai/docs/semantic-router/v1/user-guide/components/routers — 접근 2026-12-02
  - https://github.com/aurelio-labs/semantic-router/blob/main/docs/05-local-execution.ipynb — 접근 2026-12-02
- 기권: 경로 점수가 임계값 미만이면 경로를 반환하지 않는다. 벤치마크는 0.5 바에서 in-scope/out-of-scope를 나눈다.
- 보정: `fit()`으로 calibrator를 적합한다. 벤치마크에서 원점수 오차 0.15~0.33이 적합 후 0.06 이내로 줄었다.
- 적합: 학습 데이터 없이 즉시 시작, 경로 추가·삭제가 잦은 경우, 3 ms 수준 지연. 의미가 겹치는 경로와 세밀한 지시문에는 약하다.

### 1.4 SetFit

- 유형: Sentence Transformer를 소량 라벨로 대조 학습한 뒤 선형 헤드(LogisticRegression 또는 SetFitHead)를 붙이는 few-shot 분류.
- URL:
  - https://github.com/huggingface/setfit — 접근 2026-12-02
  - https://huggingface.co/blog/setfit — 접근 2026-12-02
- 기권: 기본 제공 없음. 헤드 확률에 임계값을 두거나 MAPIE를 씌워 구현한다.
- 보정: 선형 헤드의 확률을 그대로 쓰면 과신할 수 있다. 온도/Platt 또는 conformal 래퍼가 필요하다.
- 적합: 클래스당 8~16개 라벨로 시작, 한국어는 다국어 Sentence Transformer로 교체, CPU 학습 가능. 라벨이 늘면 지도 인코더 파인튜닝이 더 낫다.

### 1.5 fastText supervised

- 유형: 단어/문자 n-gram 임베딩 합 + 선형 분류기. 계층적 softmax로 큰 라벨 집합을 빠르게 처리한다.
- URL:
  - https://fasttext.cc/docs/en/supervised-tutorial.html — 접근 2026-12-02
  - https://github.com/facebookresearch/fastText — 접근 2026-12-02
  - https://fasttext.cc/docs/en/supervised-models.html — 접근 2026-12-02
- 기권: 없음. `predict-prob` 확률에 임계값을 두어야 한다.
- 보정: softmax 확률은 과신 경향이 있어 별도 보정이 필요하다. 공식 문서에 보정 절차는 없다.
- 적합: 아주 빠른 기준선, 대량 라벨, 토큰화된 한국어. 어순·문맥을 버리므로 의미 기반 선택에는 약하다.

### 1.6 scikit-learn TF-IDF + LogisticRegression

- 유형: TF-IDF 희소 벡터 + 선형 분류. 가장 단순한 지도 기준선.
- URL:
  - https://scikit-learn.org/stable/modules/generated/sklearn.feature_extraction.text.TfidfVectorizer.html — 접근 2026-12-02
  - https://scikit-learn.org/stable/modules/generated/sklearn.linear_model.LogisticRegression.html — 접근 2026-12-02
- 기권: 없음. `predict_proba` 임계값으로 구현.
- 보정: `CalibratedClassifierCV`(sigmoid/isotonic)로 보정 가능하나 이번에 해당 문서는 열지 않았다(9절).
- 적합: 수 ms~수십 ms, 수십 KB 모델, 해석 가능한 기준선. 한국어 형태소 토큰화가 성능을 좌우한다.

### 1.7 Zero-shot NLI (DeBERTa-v3)

- 유형: 전제(premise)=상태, 가설(hypothesis)="이 텍스트는 {라벨}에 관한 것이다"로 바꿔 함의 확률을 라벨 점수로 쓰는 0-shot 분류.
- URL:
  - https://huggingface.co/MoritzLaurer/deberta-v3-base-zeroshot-v1 — 접근 2026-12-02
  - https://huggingface.co/MoritzLaurer/DeBERTa-v3-base-mnli-fever-anli — 접근 2026-12-02
  - https://github.com/moritzlaurer/zeroshot-classifier/ — 접근 2026-12-02
- 기권: 없음. 함의 확률 임계값으로 구현.
- 보정: 확률 출력은 있으나 보정 없음. 가설 템플릿에 민감해 템플릿별 편향이 생긴다.
- 적합: 라벨이 자주 바뀌고 학습 데이터가 없을 때. 라벨 문구 품질에 성능이 크게 좌우된다. 영어 중심.

### 1.8 Fine-tuned ModernBERT

- 유형: ModernBERT-base(149M)/large(395M)에 분류 헤드를 붙여 지도 파인튜닝. 8,192 토큰 문맥, RoPE, unpadding.
- URL:
  - https://huggingface.co/answerdotai/ModernBERT-base — 접근 2026-12-02
  - https://arxiv.org/abs/2412.13663 — 접근 2026-12-02
- 기권: 없음. 헤드 확률 임계값 또는 MAPIE.
- 보정: 확률 출력. 온도 스케일링은 학습 후 별도 적합이 필요하다.
- 적합: 라벨 데이터가 충분(클래스당 수백)하고 정확도 상한이 필요할 때. 학습에 GPU가 필요하고 영어+코드 중심이다.

### 1.9 SBERT kNN (all-MiniLM-L6-v2)

- 유형: 문장 임베딩(384차원)을 만들어 경험 예시 벡터와 코사인 최근접 이웃으로 라벨을 고른다. 학습 없음.
- URL:
  - https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2 — 접근 2026-12-02
  - https://arxiv.org/abs/1908.10084 — 접근 2026-12-02
- 기권: 최근접 거리 임계값으로 가능하나 표준화된 방법은 없다.
- 보정: 없음. 이웃 투표 비율을 확률로 쓰면 보정되지 않는다.
- 적합: 라벨당 예시 3~10개, 라이브러리가 작을 때. 예시가 늘면 메모리·검색 비용이 선형 증가한다.

### 1.10 RouteLLM (mf / bert)

- 유형: 강모델/약모델 선호 데이터로 학습한 라우터. `mf`(행렬 분해), `sw_ranking`(유사도 가중 Elo), `bert`(BERT 분류기), `causal_llm`.
- URL:
  - https://github.com/lm-sys/RouteLLM/ — 접근 2026-12-02
  - https://arxiv.org/abs/2406.18665 — 접근 2026-12-02
  - https://www.lmsys.org/blog/2024-07-01-routellm/ — 접근 2026-12-02
- 기권: 없음. 비용 임계값 α로 강/약을 가른다.
- 보정: 승률 확률을 출력하며 α로 조절한다. 보정 지표는 공개되지 않았다.
- 적합: 두 모델 중 하나를 고르는 2지선다. 경험 N개 중 하나를 고르는 문제로 그대로 옮기려면 재학습이 필요하다.

### 1.11 LightGBM

- 유형: 결정 트리 그래디언트 부스팅. 수치·범주 특징을 입력으로 받는다.
- URL:
  - https://github.com/lightgbm-org/LightGBM — 접근 2026-12-02
  - https://lightgbm.readthedocs.io/en/latest/ — 접근 2026-12-02
- 기권: 없음. 확률 임계값으로 구현.
- 보정: isotonic/Platt 또는 `CalibratedClassifierCV`로 가능.
- 적합: 텍스트를 임베딩·길이·키워드 점수 등 특징으로 바꿀 수 있을 때. 원문 텍스트를 직접 다루지 못한다.

### 1.12 MAPIE (보정·기권 레이어)

- 유형: 모델이 아니라 scikit-learn 호환 conformal prediction/risk control 래퍼. 분류 예측 집합과 top-label 보정을 제공한다.
- URL:
  - https://github.com/scikit-learn-contrib/MAPIE/ — 접근 2026-12-02
  - https://mapie.readthedocs.io/en/stable/api/calibration/ — 접근 2026-12-02
  - https://mapie.readthedocs.io/en/stable/content/getting-started/quick-start/ — 접근 2026-12-02
- 기권: `SplitConformalClassifier.predict_set`이 여러 라벨 집합을 반환한다. 집합 크기 > 1이면 review로 보내는 방식이 표준이다.
- 보정: `TopLabelCalibrator`, `VennAbersCalibrator` 제공. 교환가능성(exchangeability) 가정 아래 marginal 보장.
- 적합: 어떤 기반 분류기든 붙여 기권 규칙을 통계적으로 만들 때. 조건부(coverage by subgroup) 보장은 추가 가정이 필요하다.

---

## 2. 스펙

### 2.1 결정 과제 정의

- 입력 상태 `s`: 한국어/영어 혼용 텍스트. 작업 설명, 사용자 발화, 또는 둘의 결합. 권장 상한 512 토큰.
- 경험 집합 `E = {e_1 ... e_N}`: 각 경험은 `id`, `title`, `description`(1~3문장), 선택적 `examples`(3~5개 발화)를 가진다. `N`은 8~50.
- 출력:
  - `choice`: `e_i` 또는 `ABSTAIN`
  - `p`: 선택 확률(또는 점수)
  - `prediction_set`: 후보 집합(conformal)
  - `route`: `auto` 또는 `review`
- 목표: `s`에 가장 잘 맞는 경험 하나를 고르고, 맞는 경험이 없으면 기권한다.

### 2.2 출력 스키마

```json
{
  "choice": "exp_07",
  "p": 0.83,
  "abstain": false,
  "prediction_set": ["exp_07"],
  "route": "auto",
  "model": "setfit-multilingual-v1",
  "latency_ms": 41.2
}
```

### 2.3 운영 제약

| 항목 | 목표 | 비고 |
|---|---|---|
| 하드웨어 | CPU 전용, 오프라인 | GPU 없음 |
| p95 지연 | ≤ 300 ms | 단일 요청, 512 토큰 |
| 상주 메모리 | ≤ 1.5 GB | 모델+런타임+인덱스 |
| 언어 | 한국어+영어 | 한국어 정확도 별도 측정 |
| 경험 수 | 8~50 | 50 초과 시 2단계(거친 분류→세부 선택) |
| 모델 크기 | ≤ 500 MB 권장 | 배포·콜드스타트 |

### 2.4 품질 목표와 데이터

- 데이터 분할: train(클래스당 20~200), calibration(200~500), test(300), OOD(100, 어떤 경험에도 맞지 않는 입력).
- 지표:
  - in-scope top-1 ≥ 0.80
  - OOD 거부율 ≥ 0.90, in-scope 오거부 ≤ 0.05
  - ECE ≤ 0.05, Brier ≤ 0.15
  - p50/p95 지연, peak RSS
- 기권 규칙: `p < t_low` 또는 `prediction_set 크기 > 1` 또는 `route == review`.
- 임계값 `t_low`는 calibration split에서 precision 0.95를 만족하는 지점으로 고른다(라벨이 있을 때).

### 2.5 후보 적합성 매트릭스

| 후보 | 학습 필요 | N지선다 | 기권 내장 | 보정 내장 | 한국어 | CPU 적합 |
|---|---|---|---|---|---|---|
| Laya | 파인튜닝 권장 | 예 | 예 | 예(재적합 필요) | 다국어 체크포인트 | 보통 |
| GLiNER2.5-Decide | 아니오(스키마) | 예 | 아니오 | 부분 | multi 변형 | 보통 |
| Semantic Router | 아니오 | 예 | 임계값 | 예(fit) | 임베딩 교체 | 좋음 |
| SetFit | 예(소량) | 예 | 아니오 | 아니오 | 다국어 ST | 좋음 |
| fastText | 예 | 예 | 아니오 | 아니오 | 토큰화 필요 | 매우 좋음 |
| sklearn TF-IDF+LR | 예 | 예 | 아니오 | 래퍼 | 토큰화 필요 | 매우 좋음 |
| Zero-shot NLI | 아니오 | 예 | 임계값 | 아니오 | 영어 중심 | 보통 |
| ModernBERT | 예(다량) | 예 | 아니오 | 아니오 | 영어 중심 | 좋음 |
| SBERT kNN | 아니오 | 예 | 임계값 | 아니오 | 임베딩 교체 | 좋음 |
| RouteLLM | 예(선호 데이터) | 2지선다 | 아니오 | 부분 | 영어 중심 | 좋음 |
| LightGBM | 예 | 예 | 아니오 | 래퍼 | 특징 의존 | 매우 좋음 |
| MAPIE | 래퍼 | 해당 없음 | 예 | 예 | 무관 | 좋음 |

---

## 3. CPU 지연

### 3.1 공개된 값

| 후보 | 공개 값 | 측정 조건 | 출처 |
|---|---|---|---|
| Laya (영어) | 39.5 ms/1문항, 158.6 ms/10문항 배치 | Tesla T4 GPU | HF 모델 카드 |
| Laya (다국어) | 32.8 ms/1문항, 72.3 ms/10문항 | T4 GPU | HF 모델 카드 |
| Laya (CPU) | 193~464 ms/요청, 체크포인트 사전 로드 | CPU, 상태 길이에 따라 | laya.tools 가이드(README 인용) |
| Laya (CPU, 긴 상태) | 0.3~2 s | laya-cpu-benchmark | laya.tools 가이드 |
| Laya INT8 (다국어) | 15.6 ms/문항 | 4 vCPU Xeon, edgejev ONNX INT8 | laya.tools 가이드 |
| Laya OpenVINO INT8 | 40 ms/문항 (PyTorch fp32 136 ms) | 12세대 Intel CPU | laya.tools 가이드 |
| GLiNER2.5-Decide | 167.3 ms p50 | 48 vCPU Xeon, 64 토큰, 배치 1 | Fastino 블로그 |
| GLiNER2.5-Decide | 38.3~47.3 ms p50 | V100/L4/T4/A100, 64 토큰 | Fastino 블로그 |
| Semantic Router (FastEmbed) | 3 ms p50, 3 ms p95, 978 q/s | 32코어 Linux, 로컬 임베딩 | Aurelio 벤치마크 |
| Semantic Router (노트북) | 30 ms ± 9.15 ms/호출 | 노트북 CPU, FastEmbed | local-execution 노트북 |
| SetFit | 학습 30 s (8예시/클래스), V100 | 추론 값 없음 | HF 블로그 |
| fastText | 1B 단어 학습 <10분, 50만 문장/30만 라벨 분류 <5분 | 멀티코어 CPU | fastText 블로그 |
| Zero-shot NLI (large) | 696 text/s | A100 GPU | DeBERTa-v3-large 모델 카드 |

### 3.2 측정 계획 (이 저장소에서 실행할 값)

공개 값은 하드웨어가 다르므로 그대로 비교할 수 없다. 아래 프로토콜로 후보별 p50/p95를 직접 잰다.

1. 모델 로드 후 워밍업 30회, 측정 200회. 배치 1, 상태 길이 64/256/512 토큰.
2. `time.perf_counter_ns()`로 호출 구간만 측정한다. 토크나이즈·후처리 포함/제외를 별도로 기록한다.
3. 스레드 고정: Linux `taskset -c 0-3`, Windows `Start-Process -Affinity`. 스레드 수는 4로 고정.
4. 보고: p50, p95, p99, 처리량(q/s). 3회 반복해 중앙값.
5. 콜드 스타트: 모델 다운로드·로드를 제외한 "프로세스 시작→첫 응답"도 별도 기록.

```python
# bench_latency.py (개요)
import time, statistics, psutil
def bench(fn, warmup=30, runs=200):
    for _ in range(warmup): fn()
    xs = []
    for _ in range(runs):
        t0 = time.perf_counter_ns(); fn(); xs.append((time.perf_counter_ns()-t0)/1e6)
    xs.sort()
    return {"p50": xs[len(xs)//2], "p95": xs[int(len(xs)*0.95)], "p99": xs[int(len(xs)*0.99)]}
```

### 3.3 잠정 판단

- 즉시 배포 가능한 지연: Semantic Router(3 ms), fastText/sklearn(수 ms 예상), SBERT kNN(임베딩 1회 + 검색).
- 300 ms 예산 안: Laya 다국어 CPU(사전 로드 시 193~464 ms는 경계), GLiNER(167 ms), SetFit/ModernBERT(모델 크기에 따라 50~200 ms 예상).
- 예산 초과 위험: Laya 영어 CPU(최대 464 ms), NLI large CPU, 콜드 스타트가 잦은 구성.

---

## 4. 메모리

### 4.1 파라미터·가중치 (산술 계산)

| 후보 | 파라미터 | fp32 가중치(계산) | 공개된 파일 크기 | 비고 |
|---|---|---|---|---|
| Laya 영어 | 421M | ≈1.68 GB | 847 MB(디스크), 844 MB(16-bit GGUF), 449 MB(8-bit) | 런타임 메모리는 별도 |
| Laya 다국어 | 322M | ≈1.29 GB | 647 MB급으로 안내 | 모델 카드 수치 |
| GLiNER2.5-Decide | 340M | ≈1.36 GB | 공개 없음 | DeBERTa-v3-large |
| Semantic Router | 임베딩 모델 의존 | BGE-small ≈90 MB(fp32) | FastEmbed 양자화 ONNX | 인덱스 별도 |
| SetFit (MPNet) | 110M | ≈440 MB | 공개 없음 | 헤드는 수 KB |
| fastText | 어휘·버킷 의존 | 버킷 2M×dim 100×4B ≈800 MB | 압축 1.4~1.7 MB, 일반 387~494 MB | `-cutoff`로 축소 |
| sklearn TF-IDF+LR | 특징×클래스 | 5만 특징×50 클래스×8B ≈20 MB | 공개 없음 | 어휘 사전 별도 |
| Zero-shot NLI base | ≈184M | ≈736 MB | 공개 없음 | large는 ≈1.8 GB |
| ModernBERT base | 149M | ≈596 MB | 공개 없음 | large 395M ≈1.58 GB |
| SBERT all-MiniLM | 22.7M | ≈91 MB | 공개 없음 | 384차원 |
| RouteLLM BERT | ≈110M | ≈440 MB | 공개 없음 | mf는 더 작음 |
| LightGBM | 트리 수 의존 | 수 MB | 공개 없음 | 특징 수에 비례 |
| MAPIE | 기반 모델 + 점수 배열 | cal×클래스×8B | 해당 없음 | 래퍼 |

### 4.2 인덱스·런타임 메모리

- SBERT kNN: 벡터 1개 = 384×4 B = 1,536 B. 10만 개 ≈154 MB, 100만 개 ≈1.54 GB. float16이면 절반.
- Semantic Router: 경로 발화 수 × 임베딩 차원. 발화 1,000개×384×4 B ≈1.5 MB로 작다.
- Laya: 체크포인트 3개를 동시에 올리면 합계 ≈1.16B 파라미터(문서 표기). `max_loaded` 기본 2, 메모리 제약 시 1로 낮추라고 안내.
- GLiNER/Laya/ModernBERT: fp32 가중치 + 활성값 + 배치. 512 토큰 단일 요청이면 활성값은 수백 MB 수준으로 추정되나 **미측정**이다.

### 4.3 측정 방법

1. 로드 전 `psutil.Process().memory_info().rss` 기록.
2. 모델 로드 후 5초 대기, RSS 재기록 → 차이를 "상주 증가"로 보고.
3. 200회 추론 중 10회마다 RSS 샘플 → 최대값을 "peak"로 보고.
4. Linux는 `resource.getrusage(RUSAGE_SELF).ru_maxrss`(KB), Windows는 `Get-Process -Id $pid | Select WorkingSet64`를 교차 확인.
5. 인덱스는 별도로 `sys.getsizeof` + numpy `nbytes` 합으로 계산하고, 프로세스 RSS와 대조한다.

---

## 5. 언어 근거

한국어 성능은 이번 조사에서 **직접 측정하지 않았다**. 아래는 구조적 근거와 공개 진술만 정리한 것이다.

| 후보 | 한국어 근거 | 판정 |
|---|---|---|
| Laya | `laya-multilingual`(mmBERT-base, 256k vocab)이 100+ 언어를 표방. 다만 공개 벤치마크의 비영어는 MASSIVE 13개 언어 0.451, XNLI 14개 언어 0.731이며 한국어 수치는 없다. 영어 체크포인트는 비라틴 문자에서 붕괴한다고 명시. | **불확실** |
| GLiNER2.5-Decide | 모델 카드는 영어 전용이라고 명시. `GLiNER2.5-multi-Decide`(287M)가 다국어용이나 한국어 수치 없음. | **불확실** |
| Semantic Router | 구조는 언어 중립. 기본 예시는 `bge-small-en`(영어). 한국어는 다국어/한국어 임베딩으로 교체해야 한다. | **교체 필요** |
| SetFit | "어떤 Sentence Transformer든" 사용 가능, 다국어 지원을 명시. 한국어는 `paraphrase-multilingual-*` 등으로 교체. | **가능** |
| fastText | 언어 중립. 한국어는 형태소 토큰화 또는 문자 n-gram(`-minn/-maxn`)이 필요. | **전처리 필요** |
| sklearn TF-IDF+LR | 언어 중립. 한국어 형태소 분석기(Kiwi, Okt 등) 또는 문자 n-gram이 성능을 좌우. | **전처리 필요** |
| Zero-shot NLI | 인용한 모델은 영어 NLI로 학습. 한국어는 다국어 NLI 모델이 필요하며 이번에 확인하지 않았다. | **부적합(현 모델)** |
| ModernBERT | 학습 데이터가 영어+코드라고 모델 카드가 명시. 한국어 성능 저하 가능. | **부적합** |
| SBERT kNN | 임베딩 모델 의존. all-MiniLM은 영어. 한국어는 다국어 임베딩으로 교체. | **교체 필요** |
| RouteLLM | 학습 데이터 81% 영어, 100+ 언어 포함. BERT 라우터는 영어 BERT-base. 한국어 검증 없음. | **불확실** |
| LightGBM | 특징이 한국어를 반영해야 함. 원문 텍스트 직접 처리 불가. | **특징 의존** |
| MAPIE | 언어 무관. 기반 모델의 언어 능력을 그대로 상속. | **무관** |

핵심: 한국어를 1급 요구로 두면 **다국어 임베딩을 교체할 수 있는 후보(SetFit, Semantic Router, SBERT kNN)** 가 구조적으로 유리하다. Laya 다국어와 GLiNER multi는 후보이나 한국어 근거가 없다.

---

## 6. 실패 모드

### 6.1 후보별

| 후보 | 실패 모드 | 트리거 | 완화 |
|---|---|---|---|
| Laya | zero-shot 정확도가 다수 클래스보다 낮음(0.362 vs 0.461) | 자체 라벨로 파인튜닝 안 함 | 자체 데이터 파인튜닝 + 온도 재적합 |
| Laya | 과신(ECE 0.466) | 출하 체크포인트 그대로 사용 | 질문 유형·옵션 수별 온도 적합 |
| Laya | `unbound` 오탐 71% | 정상 입력 | `route` 게이트 사용, `unbound` 단독 사용 금지 |
| Laya | `noul`이 라벨을 따라감 | 예/아니오 질문 | 2지선다 `choice`로 재구성 |
| Laya | CPU 지연 193~464 ms | 사전 로드 안 함, 긴 상태 | INT8/OpenVINO, 상태 축약, 사전 로드 |
| GLiNER | 영어 외 성능 미검증 | 한국어 입력 | multi 변형 + 한국어 평가 |
| GLiNER | vendor 자체 벤치마크 의존 | 독립 평가 부재 | 자체 test set으로 재측정 |
| GLiNER | 기권 미내장 | OOD 입력 | `other` 라벨 + 임계값 |
| Semantic Router | out-of-scope 거부율 82%(FastEmbed, 0.5 바) | OOD 입력 | `fit()` 보정, 임계값 조정, OOD 발화 추가 |
| Semantic Router | 의미가 겹치는 경로 혼동 | 경로 설명이 유사 | 경로 통합, 계층 라우팅 |
| SetFit | 라벨 과소·불균형 시 과적합 | 클래스당 <8 | 최소 8~16, 층화 분할, 조기 종료 |
| SetFit | 확률 미보정 | 임계값을 확률로 설정 | Platt/온도, MAPIE |
| fastText | 어순·부정 표현 무시 | "결제를 취소하지 마" 류 | 문자 n-gram, 규칙 전처리, 인코더로 대체 |
| fastText | 확률 과신 | softmax 그대로 사용 | 온도/isotonic |
| sklearn | 선형 한계, 의미 일반화 약함 | 패러프레이즈 | 임베딩 특징 결합, 인코더로 대체 |
| sklearn | 한국어 토큰화 품질 | 형태소 오분석 | Kiwi/Okt, 문자 n-gram 병행 |
| NLI | 가설 템플릿 민감 | 라벨 문구 변경 | 템플릿 고정, 다중 템플릿 평균 |
| NLI | 다중 라벨·계층 라벨 처리 곤란 | 복합 라벨 | 라벨을 단일문으로 분해 |
| ModernBERT | 학습 데이터·GPU 비용 | 데이터 부족 | SetFit/선형 기준선 먼저 |
| ModernBERT | 영어 편향 | 한국어 | 다국어 인코더로 교체 |
| SBERT kNN | 이웃 품질이 임베딩에 의존 | 도메인 불일치 | 도메인 임베딩, 예시 보강 |
| SBERT kNN | 메모리 선형 증가 | 예시 100만 개 | ANN 인덱스, float16 |
| RouteLLM | 2지선다 전용 | N지선다 | 다중 분류로 재학습 |
| RouteLLM | 저데이터에서 BERT 라우터가 랜덤 수준 | Arena 데이터만 사용 | 선호 데이터 증강, mf 사용 |
| LightGBM | 텍스트 의미 손실 | 원문만 입력 | 임베딩·키워드 특징 추가 |
| MAPIE | 교환가능성 가정 위반 | 시간에 따른 분포 이동 | 교환성 검정, 주기적 재적합 |
| MAPIE | marginal 보장만 | 하위 그룹 보장 필요 | 조건부 conformal 또는 그룹별 적합 |

### 6.2 공통 실패 모드

- **라벨 드리프트**: 경험이 추가·삭제되면 확률 의미가 바뀐다. 버전별 재보정이 필요하다.
- **OOD 부재**: 어떤 경험에도 맞지 않는 입력을 test에 넣지 않으면 기권 규칙이 검증되지 않는다.
- **클래스 불균형**: top-1만 보면 소수 경험을 버린다. macro F1과 per-class recall을 함께 본다.
- **토큰 한도 절단**: 긴 상태를 자르면 핵심 단서가 사라진다. 512 토큰 초과 비율을 먼저 측정한다.

---

## 7. 반대 증거

1. **Laya의 "결정 모델" 성능은 zero-shot에서 무너진다.**
   모델 카드 스스로 typed-decisions zero-shot 정확도 0.362(영어), 0.352(다국어)를 밝히며, 이는 랜덤 0.318과 다수 클래스 0.461 사이다. 0.766은 해당 벤치마크 학습 분할로 파인튜닝한 체크포인트의 값이다. "결정 모델"이라는 표현만 보고 zero-shot 범용 엔진으로 채택하면 안 된다.
   출처: https://huggingface.co/convaiinnovations/laya — 접근 2026-12-02

2. **33 ms는 GPU 값이고 CPU는 6~14배 느리다.**
   헤드라인 32.8~39.5 ms는 T4 기준이다. 같은 문서가 CPU에서 193~464 ms(사전 로드), 긴 상태에서 0.3~2 s를 보고한다. 300 ms 예산을 걸면 Laya 영어 CPU는 경계선이거나 초과한다.
   출처: https://laya.tools/guides/run-laya-locally — 접근 2026-12-02

3. **GLiNER의 우위는 vendor 자체 벤치마크다.**
   17개 데이터셋 평균 60.2% exact-match는 10번 중 4번 틀린다는 뜻이다. 벤치마크가 Fastino 내부 생성이며, 경쟁 모델(Laya, JevK5, SemIf) 수치도 같은 회사 측정이다. 독립 재현 전에는 우위를 확정할 수 없다.
   출처: https://fastino.ai/blog/gliner-2-5-decide-open-weight-decision-model — 접근 2026-12-02

4. **임베딩 라우터의 OOD 거부는 생각보다 약하다.**
   Semantic Router 벤치마크에서 FastEmbed 인덱스는 top-1 97.3%지만 out-of-scope 거부율은 82.0%(0.5 바)다. OpenAI 임베딩도 88.7%다. "3 ms"의 대가는 OOD에서 5번 중 1번 가까이 잘못 통과시키는 것이다.
   출처: https://docs.aurelio.ai/docs/semantic-router/v1/user-guide/concepts/benchmarks — 접근 2026-12-02

5. **저데이터에서 고용량 라우터는 랜덤과 구분되지 않는다.**
   RouteLLM 논문 표에서 Arena 데이터만 쓴 BERT 라우터의 CPT(50%)는 49.43%로 랜덤 50.07%와 사실상 같다. 선호 데이터 증강 후에야 19.58%로 개선된다. 라벨이 적을 때 큰 모델을 쓰는 것이 자동으로 이득이 아니다.
   출처: https://arxiv.org/abs/2406.18665 — 접근 2026-12-02

---

## 8. 재현 명령

모든 명령은 비대화형으로 실행하고 `timeout`을 명시한다. 아래는 Linux/macOS 기준이며 Windows PowerShell은 같은 명령을 `$null |` 파이프와 `Start-Process`로 바꾼다. 후보마다 다운로드 ID·양자화 변형·실행 명령·측정 스크립트를 명시한다.

### 8.1 공통 환경

```bash
# 예상 2~5분
timeout 600 python -m venv .venv-decision
timeout 600 . .venv-decision/bin/activate
timeout 600 pip install -U pip
timeout 600 pip install numpy scikit-learn psutil
```

### 8.2 Laya

- 다운로드 ID: `convaiinnovations/laya` (다국어 변형 `convaiinnovations/laya-multilingual`)
- 양자화 변형: INT8 ONNX/OpenVINO, 8-bit GGUF, fp32 원본
- 측정 스크립트: `bench_latency.py` (워밍업 30, 측정 200회, p50/p95)

```bash
# 설치 + 모델 로드 (첫 실행은 다운로드로 수 분)
timeout 900 pip install -U laya
timeout 900 python - <<'PY'
from laya import Router
r = Router(preload=True)
q = {"route": {"type": "choice", "instructions": "Which experience applies?",
               "criteria": {"e1": "billing", "e2": "technical", "e3": "other"}}}
out = r.predict("결제가 두 번 청구됐습니다. 환불해 주세요.", q)
print(out["answers"]["route"], out["routing"])
PY
```

```bash
# CPU 지연 측정 (워밍업 30, 200회)
timeout 900 python - <<'PY'
import time, statistics
from laya import Router
r = Router(preload=True)
q = {"x": {"type": "choice", "instructions": "pick", "criteria": {"a": "a", "b": "b"}}}
s = "결제가 두 번 청구됐습니다."
for _ in range(30): r.predict(s, q)
xs=[]
for _ in range(200):
    t=time.perf_counter_ns(); r.predict(s,q); xs.append((time.perf_counter_ns()-t)/1e6)
xs.sort(); print("p50", xs[100], "p95", xs[190])
PY
```

### 8.3 GLiNER2.5-Decide

- 다운로드 ID: `fastino/GLiNER2.5-Decide` (다국어 변형 `GLiNER2.5-multi-Decide`)
- 양자화 변형: FP16/BF16 추론, ONNX INT8 변환 가능 (공개 가중치는 fp32)
- 측정 스크립트: `bench_latency.py` (64토큰 배치 1, p50)

```bash
timeout 900 pip install "gliner2[local]"
timeout 900 python - <<'PY'
from gliner2 import AutoExtractor
m = AutoExtractor.from_pretrained("fastino/GLiNER2.5-Decide")
print(m.classify_text("I need a refund for a duplicate charge.",
      {"intent": ["refund_request", "cancel_subscription", "login_problem", "other"]}))
PY
```

### 8.4 Semantic Router IndexedRouter

- 다운로드 ID: `aurelio-labs/semantic-router` 저장소 + `BAAI/bge-small-en-v1.5` FastEmbed 인덱스
- 양자화 변형: FastEmbed 양자화 ONNX (INT8)
- 측정 스크립트: `bench_latency.py` (p50/p95, q/s)

```bash
timeout 600 pip install -qU "semantic-router[fastembed]"
timeout 600 python - <<'PY'
from semantic_router import IndexedRouter, Route
from semantic_router.encoders import FastEmbedEncoder
routes=[Route(name="billing", utterances=["refund my duplicate charge","invoice is wrong"]),
        Route(name="technical", utterances=["the app crashes","login fails"])]
r=IndexedRouter(encoder=FastEmbedEncoder(name="BAAI/bge-small-en-v1.5"), routes=routes)
r.fit(["refund please","app crash"], ["billing","technical"])  # 보정 예시
print(r("I was charged twice"))
PY
```

### 8.5 SetFit

- 다운로드 ID: `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` + SetFit 헤드
- 양자화 변형: 해당 없음 (fp32 선형 헤드)
- 측정 스크립트: `bench_latency.py` (predict_proba p50/p95)

```bash
timeout 900 pip install setfit
timeout 900 python - <<'PY'
from setfit import SetFitModel
m = SetFitModel.from_pretrained("sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
                                labels=["billing","technical","other"])
# Trainer로 소량 라벨 학습 후:
# print(m.predict_proba(["결제가 두 번 청구됐어요"]))
PY
```

### 8.6 fastText supervised

- 다운로드 ID: `facebookresearch/fastText` (pip `fasttext`)
- 양자화 변형: 해당 없음 (선형 softmax 모델, fp32)
- 측정 스크립트: `bench_latency.py` (predict-prob p50)

```bash
timeout 600 pip install fasttext
timeout 300 bash -c 'head -n 12000 train.txt > tr.txt; tail -n 3000 train.txt > va.txt'
timeout 600 fasttext supervised -input tr.txt -output model -epoch 25 -lr 1.0 -wordNgrams 2
timeout 300 fasttext test model.bin va.txt
```

### 8.7 scikit-learn TF-IDF + LogisticRegression

- 다운로드 ID: pip `scikit-learn` (`TfidfVectorizer` + `LogisticRegression`)
- 양자화 변형: 해당 없음 (희소 선형 모델, fp32)
- 측정 스크립트: `bench_latency.py` (predict_proba p50)

```bash
timeout 600 python - <<'PY'
from sklearn.pipeline import make_pipeline
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.calibration import CalibratedClassifierCV
p = make_pipeline(TfidfVectorizer(analyzer="char_wb", ngram_range=(2,4)),
                  CalibratedClassifierCV(LogisticRegression(max_iter=1000)))
# p.fit(X_train, y_train); print(p.predict_proba([...]))
PY
```

### 8.8 Zero-shot NLI (DeBERTa-v3)

- 다운로드 ID: `MoritzLaurer/deberta-v3-base-zeroshot-v1`
- 양자화 변형: FP16/BF16, ONNX INT8 변환 가능
- 측정 스크립트: `bench_latency.py` (pipeline 호출 p50)

```bash
timeout 900 pip install "transformers[sentencepiece]" sentence-transformers
timeout 900 python - <<'PY'
from transformers import pipeline
z = pipeline("zero-shot-classification", model="MoritzLaurer/deberta-v3-base-zeroshot-v1")
print(z("결제가 두 번 청구됐습니다", ["billing","technical","other"], hypothesis_template="이 텍스트는 {}에 관한 것이다."))
PY
```

### 8.9 Fine-tuned ModernBERT

- 다운로드 ID: `answerdotai/ModernBERT-base` (large는 `ModernBERT-large`)
- 양자화 변형: FP16/BF16, ONNX INT8 변환 가능
- 측정 스크립트: `bench_latency.py` (분류 헤드 p50)

```bash
timeout 900 pip install "transformers[sentencepiece]"
timeout 900 python - <<'PY'
from transformers import AutoModelForSequenceClassification, AutoTokenizer
tok = AutoTokenizer.from_pretrained("answerdotai/ModernBERT-base")
m = AutoModelForSequenceClassification.from_pretrained("answerdotai/ModernBERT-base", num_labels=3)
print(m(**tok("결제가 두 번 청구됐습니다", return_tensors="pt")).logits.softmax(-1))
PY
```

### 8.10 SBERT kNN (all-MiniLM-L6-v2)

- 다운로드 ID: `sentence-transformers/all-MiniLM-L6-v2`
- 양자화 변형: FP16 저장, ONNX INT8 변환 가능
- 측정 스크립트: `bench_latency.py` (encode+cos p50)

```bash
timeout 600 python - <<'PY'
from sentence_transformers import SentenceTransformer, util
m = SentenceTransformer("sentence-transformers/all-MiniLM-L6-v2")
e = m.encode(["refund duplicate charge","app crashes"], normalize_embeddings=True)
q = m.encode(["I was charged twice"], normalize_embeddings=True)
print(util.cos_sim(q, e))
PY
```

### 8.11 RouteLLM (mf / bert)

- 다운로드 ID: `lm-sys/RouteLLM` 저장소 (mf/bert 라우터 체크포인트)
- 양자화 변형: FP16 (BERT 라우터), ONNX INT8 변환 가능
- 측정 스크립트: `bench_latency.py` (라우터 점수 p50)

```bash
# 저장소는 §1 다운로드 ID에서 받아 로컬 경로 ./RouteLLM 에 둔다.
timeout 900 python -m pip install -e ./RouteLLM
timeout 900 python bench_latency.py --adapter routellm
```

### 8.12 LightGBM

- 다운로드 ID: pip `lightgbm`
- 양자화 변형: 해당 없음 (트리 앙상블)
- 측정 스크립트: `bench_latency.py` (predict p50)

```bash
timeout 600 pip install lightgbm
timeout 300 python - <<'PY'
import lightgbm as lgb
booster = lgb.train({"objective": "multiclass", "num_class": 3, "verbosity": -1},
                    lgb.Dataset(X_train, y_train))
print(booster.predict(X_test[:1]))
PY
```

### 8.13 MAPIE (보정·기권 레이어)

- 다운로드 ID: pip `mapie` (`scikit-learn-contrib/MAPIE`)
- 양자화 변형: 해당 없음 (래퍼, 기반 모델 정밀도를 따름)
- 측정 스크립트: `bench_latency.py` (predict_set p50)

```bash
timeout 600 pip install mapie
timeout 300 python - <<'PY'
from mapie.classification import SplitConformalClassifier
# base = fitted classifier
# c = SplitConformalClassifier(estimator=base, confidence_level=0.9, conformity_score="lac", prefit=True)
# c.conformalize(X_cal, y_cal); print(c.predict_set(X_test))
PY
```

### 8.14 벤치마크 하네스 (권장)

```bash
# 후보별 어댑터를 만들어 동일 test/OOD로 비교한다.
timeout 1800 python bench_all.py --models laya,semrouter,setfit,fasttext,sklearn --n 300 --ood 100
```

---

## 9. 미검증

이 문서에서 확인하지 못한 것들이다. 결론을 내리기 전에 반드시 채워야 한다.

1. **한국어 정확도**: 12개 후보 모두 한국어 test set 수치가 없다. Laya 다국어, GLiNER multi, SetFit 다국어, SBERT 다국어 임베딩을 같은 한국어 데이터로 비교해야 한다.
2. **대상 하드웨어 p50/p95**: 공개 값은 T4, 32코어/48 vCPU Xeon, 노트북 혼재다. 이 저장소의 실제 CPU에서 3절 프로토콜로 재측정하지 않았다.
3. **런타임 peak RSS**: 4.1절은 가중치 산술값이다. 활성값·배치·런타임 오버헤드를 포함한 peak는 측정하지 않았다.
4. **Laya `abstain` 임계값의 한국어 동작**: 위험률 10% 설정이 한국어 OOD에서 어떤 거부율을 내는지 모른다.
5. **GLiNER2.5-multi-Decide의 한국어 품질**: 모델 카드에 수치가 없다. 다국어 변형 자체를 로드해 보지 않았다.
6. **NLI 모델 라이선스**: `deberta-v3-base-zeroshot-v1` 계열의 학습 데이터 라이선스가 상업 사용에 적합한지 확인하지 않았다. `-c` 변형은 상업용 데이터만 쓴다고 카드가 말하지만, 이번에 그 변형을 직접 열지 않았다.
7. **RouteLLM 선호 데이터 라이선스**: Arena 데이터 재배포 조건을 확인하지 않았다.
8. **Semantic Router 저장소 라이선스**: 벤치마크 문서만 확인했고 LICENSE 파일을 열지 않았다.
9. **`CalibratedClassifierCV` 공식 문서**: sklearn 보정 문서 페이지를 열지 않았다. `LogisticRegression`/`TfidfVectorizer` 페이지만 확인했다.
10. **경험 수 50 초과 시 2단계 라우팅**: 설계만 제안했고 측정하지 않았다.
11. **콜드 스타트**: 모델 다운로드·로드 시간을 후보별로 재지 않았다.
12. **동시성**: 단일 요청만 가정했다. 다중 요청 배치·스레드 경합은 측정하지 않았다.

---

## 10. 권장

### 10.1 권장 순위

**R1 — SetFit(다국어 Sentence Transformer) + 온도 보정 + 임계값 기권**
- 이유: 클래스당 8~16개 라벨로 시작할 수 있고, 한국어는 다국어 ST로 교체하면 되며, 모델이 110M급이라 CPU 300 ms 예산에 들어갈 가능성이 높다. 지도 학습이므로 Laya zero-shot의 0.362 문제를 피한다.
- 전제: 라벨 데이터가 클래스당 최소 8개, 가능하면 20개 이상.
- 보정: calibration split에서 온도/Platt 적합, `p < t_low`이면 기권.
- 탈락 아님, 1순위.

**R2 — Semantic Router IndexedRouter(다국어 임베딩) + `fit()` 보정 + OOD 발화**
- 이유: 학습 없이 3 ms p50으로 즉시 시작할 수 있고, 경로 추가·삭제가 쉽다. 1주 내 기준선을 만들기에 가장 빠르다.
- 전제: OOD 발화를 경로에 넣고 `fit()`으로 임계값을 맞출 것. 벤치마크의 82% 거부율을 그대로 받아들이지 말 것.
- 용도: R1의 라벨이 아직 없을 때의 임시 기준선, 또는 1단계 거친 라우팅.

**R3 — Fine-tuned ModernBERT(다국어 인코더로 교체) 또는 Laya-typed-decisions 자체 라벨 파인튜닝**
- 이유: R1/R2가 품질 목표(top-1 0.80, ECE 0.05)를 못 넘을 때 정확도 상한을 올린다. Laya는 자체 라벨로 파인튜닝하면 0.766 수준을 기대할 수 있으나, 한국어는 별도 검증이 필요하다.
- 전제: 클래스당 수백 라벨, 학습 GPU, 충분한 평가 세트.
- 탈락 아님, 3순위(상한 확보용).

### 10.2 탈락 후보와 이유

| 후보 | 탈락 이유 |
|---|---|
| Laya zero-shot | 자체 라벨 없이 쓰면 다수 클래스보다 낮음(0.362 vs 0.461), 과신(ECE 0.466), `unbound` 오탐 71% |
| GLiNER2.5-Decide (영어판) | 영어 전용, 기권 미내장, vendor 자체 벤치마크만 존재 |
| fastText 단독 | 어순·부정·문맥 손실, 확률 미보정. 기준선으로만 유효 |
| sklearn TF-IDF+LR 단독 | 의미 일반화 약함, 한국어 토큰화 의존. 기준선으로만 유효 |
| Zero-shot NLI | 가설 템플릿 민감, 한국어 모델 미확인, 보정 없음 |
| RouteLLM | 2지선다 전용, 선호 데이터 필요, 저데이터에서 랜덤 수준 |
| LightGBM 단독 | 원문 텍스트 직접 처리 불가, 특징 설계 부담 |
| MAPIE 단독 | 모델이 아니라 래퍼. R1/R3에 붙여서만 사용 |

### 10.3 신뢰도

- 전체 신뢰도: **중간(medium)**.
- 근거가 강한 부분: Laya의 한계(모델 카드 자체 진술), Semantic Router의 지연·OOD 수치(공식 벤치마크), fastText/sklearn의 구조적 특성.
- 근거가 약한 부분: 한국어 정확도, 대상 CPU 실측, 런타임 메모리. 이 셋은 9절의 미검증 항목이며, 결론을 뒤집을 수 있다.

### 10.4 미해결 질문

1. 경험 라이브러리의 실제 크기 N과 클래스당 라벨 수는 얼마인가? (R1 vs R3 갈림)
2. 한국어 상태의 길이 분포는? 512 토큰 초과 비율이 10%를 넘으면 Laya/ModernBERT 전략을 다시 짠다.
3. 기권의 비용 구조는? 오거부(in-scope를 review로 보냄)와 오통과(OOD를 auto로 보냄) 중 어느 쪽이 더 비싼가?
4. 경험 설명을 누가 관리하는가? Semantic Router는 발화 품질에, NLI는 가설 문구에, SetFit은 라벨 일관성에 민감하다.
5. 배포 환경의 실제 CPU 세대와 코어 수는? INT8/OpenVINO 이득이 여기서 갈린다.
6. 모델 업데이트 주기는? 잦으면 재보정 비용이 큰 Laya/GLiNER보다 경량 기준선이 유리하다.
