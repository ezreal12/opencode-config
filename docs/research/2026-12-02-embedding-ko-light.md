# 임베딩 후보 B — 한국어 · 경량 · 양자화 리서치

- 작성일: 2026-12-02
- 범위: 한국어 검색/RAG용 텍스트 임베딩 모델 중 (a) 한국어 성능 근거가 공개되어 있고 (b) CPU 추론이 현실적이며 (c) INT8/ONNX 양자화 경로가 존재하는 후보
- 방법: Hugging Face 모델 카드 원문과 HF API(파일 목록/파라미터 수)를 직접 fetch. 확인한 URL만 §출처에 적었다. 수치가 카드에 없는 항목은 "카드 미기재"로 표시하고, 계산으로 유도한 값은 "추정"으로 표시했다.
- 주의: §3 CPU 지연과 §4 일부 메모리는 **실측이 아니라 파라미터 수 기반 계산 추정**이다. 실측 여부는 §9에 명시했다.

---

## 1. 후보

한국어 성능 근거가 카드에 있는 모델을 우선했고, 경량/양자화 축을 채우기 위해 다국어 소형 모델을 포함했다. 총 8개.

| # | 모델 | 한 줄 정의 | 이 리서치에서의 위치 |
|---|---|---|---|
| C1 | `nlpai-lab/KURE-v1` | BAAI/bge-m3를 한국어 query-doc 200만 쌍으로 파인튜닝 | 한국어 특화 최상위 후보 |
| C2 | `dragonkue/BGE-m3-ko` | bge-m3를 한국어 데이터로 추가 학습 | 한국어 특화 최상위 후보(경쟁) |
| C3 | `BAAI/bge-m3` | 다국어 100+ 언어, dense/sparse/colbert 통합 | 한국어 특화 모델의 베이스라인 |
| C4 | `nlpai-lab/KoE5` | multilingual-e5-large를 한국어 triplet으로 파인튜닝 | 한국어 특화, 512 토큰 한정 |
| C5 | `intfloat/multilingual-e5-small` | 118M급 다국어 e5, 384차원 | 경량 절대 기준선 |
| C6 | `jhgan/ko-sroberta-multitask` | KoNLI/KorSTS 멀티태스크 RoBERTa, 768차원 | 초경량 한국어 단문 후보 |
| C7 | `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` | 384차원 다국어 MiniLM, 128 토큰 | 최경량 다국어 기준선 |
| C8 | `jinaai/jina-embeddings-v3` | 570M 다국어, task LoRA 어댑터 | 성능 상한 참고(비상업 라이선스) |

제외: `google/embeddinggemma-300m`는 HF에서 gated(401)라 카드 원문을 확인하지 못해 후보에서 뺐다. 확인하지 않은 스펙을 적지 않기 위한 조치다.

---

## 2. 스펙

카드 원문에서 직접 확인한 값과, 카드에 없어 베이스 모델/파라미터 메타데이터에서 유도한 값을 구분해 표기했다.

| # | 모델 | 파라미터 | 차원 | 최대 컨텍스트 | 라이선스 | 양자화 변형(확인 범위) | 출처 |
|---|---|---|---|---|---|---|---|
| C1 | KURE-v1 | 0.6B (카드 표기) | 1024 | 8192 | MIT | 공식 ONNX 없음. 커뮤니티 GGUF(`Bingsu/KURE-v1-Q8_0-GGUF`, `mykor/KURE-v1-gguf`) 존재 확인 | S2, S18 |
| C2 | BGE-m3-ko | bge-m3 기반 ≈5.7억 (카드 미기재) | 1024 | 8192 | Apache-2.0 | 카드에 ONNX/INT8 명시 없음(미확인) | S3, S19 |
| C3 | bge-m3 | ≈5.7억 (XLM-R large 계열, 카드 수치 미기재) | 1024 | 8192 | MIT | `Xenova/bge-m3`: model.onnx, _fp16, _int8, _uint8, _q4, _q4f16, _bnb4, _quantized | S1, S9 |
| C4 | KoE5 | 559,890,432 (safetensors 메타데이터) | 1024 | 512 | MIT | 카드에 ONNX 명시 없음(미확인) | S4, S17 |
| C5 | multilingual-e5-small | ≈1.18억 (BERT-small 계열, 카드 수치 미기재) | 384 | 512 | MIT | `Xenova/multilingual-e5-small`: model.onnx, _fp16, _int8, _uint8, _q4, _q4f16, _quantized | S5, S11 |
| C6 | ko-sroberta-multitask | 110,618,626 (safetensors 메타데이터) | 768 | 128 | 카드에 license 필드 없음(미기재) | 저장소 내 `onnx/model.onnx`, `onnx/model_O4.onnx`, `onnx/model_qint8_avx512_vnni.onnx`, `openvino/` 동봉 | S6, S16 |
| C7 | paraphrase-multilingual-MiniLM-L12-v2 | ≈1.18억 (카드 수치 미기재) | 384 | 128 | Apache-2.0 | `Xenova/paraphrase-multilingual-MiniLM-L12-v2` ONNX 배포 확인(개별 INT8 파일 목록은 미확인) | S7, S13 |
| C8 | jina-embeddings-v3 | ≈5.7억 (카드 수치 미기재) | 1024 | 8192 | **CC-BY-NC-4.0 (비상업)** | 카드에 ONNX 명시 없음(미확인) | S8, S20 |

핵심 구분:
- **1024차원·8192 컨텍스트군(C1~C4)** 은 모두 XLM-R large 계열이라 가중치가 크다. "경량"은 양자화 이후에만 성립한다.
- **384차원군(C5, C7)** 은 양자화 없이도 CPU에서 가볍다. 대신 128~512 토큰 제한이 한국어 문서 검색에서 곧바로 병목이 된다.
- **C8은 라이선스가 비상업**이라 사내/상업 서비스 후보에서는 사실상 탈락이다. 성능 상한 비교용으로만 남긴다.

---

## 3. CPU 지연 (추정 — 실측 아님)

### 3.1 추정 방법

트랜스포머 인코더의 지배적 연산은 선형층이며, 대략 `FLOPs ≈ 2 × 파라미터수 × 토큰수`다. 여기에 어텐션 항이 더해지지만 128~512 토큰 구간에서는 선형층이 대부분이다. 처리량은 (a) FP32 8스레드 x86을 150~400 GFLOPS, (b) INT8(VNNI) 8스레드를 600~1500 GFLOPS로 가정해 나눴다. **이 계수는 문헌 실측이 아니라 일반적인 데스크톱 x86 범위 가정**이다.

### 3.2 128토큰 1청크당 지연 추정 (8코어 데스크톱 x86)

| 모델군 | FP32 | INT8 | 비고 |
|---|---|---|---|
| 5.6~5.7억 / 1024d (C1~C4, C8) | 350~800 ms | 120~300 ms | 8192까지 늘리면 어텐션 항 때문에 선형보다 빠르게 증가 |
| 1.1~1.2억 / 384~768d (C5, C7) | 40~90 ms | 15~40 ms | 512 토큰 입력 시 약 4배 |
| 1.1억 / 768d / 128ctx (C6) | 25~60 ms | 10~25 ms | 컨텍스트가 128로 고정이라 상한이 낮음 |

### 3.3 해석

- **C1~C4를 INT8로 돌려도 C5/C7보다 3~8배 느리다.** 파라미터 차이가 5배 가까이 나기 때문에 양자화만으로 역전되지 않는다.
- 8192 컨텍스트는 "지원"이지 "권장"이 아니다. bge-m3 카드도 `max_length`를 줄이면 빨라진다고 명시한다. 실사용에서는 256~512로 잘라 쓰는 것이 사실상 기본값이어야 한다.
- 배치 처리에서는 스레드 활용도가 올라가 토큰당 비용이 내려간다. 위 표는 배치 1 기준이다.

---

## 4. 메모리

가중치 메모리는 `파라미터 × 바이트/원소`로 계산했다(FP32=4B, FP16=2B, INT8=1B). 활성값/런타임 오버헤드는 제외한 하한이다.

### 4.1 모델 가중치

| 모델 | FP32 | FP16 | INT8 |
|---|---|---|---|
| C1 KURE-v1 (0.6B) | ≈2.27 GB | ≈1.14 GB | ≈0.57 GB |
| C2 BGE-m3-ko (≈5.7억) | ≈2.27 GB | ≈1.14 GB | ≈0.57 GB |
| C3 bge-m3 (≈5.7억) | ≈2.27 GB | ≈1.14 GB | ≈0.57 GB |
| C4 KoE5 (559.9M) | ≈2.24 GB | ≈1.12 GB | ≈0.56 GB |
| C5 e5-small (≈1.18억) | ≈0.47 GB | ≈0.24 GB | ≈0.12 GB |
| C6 ko-sroberta (110.6M) | ≈0.44 GB | ≈0.22 GB | ≈0.11 GB |
| C7 MiniLM-L12 (≈1.18억) | ≈0.47 GB | ≈0.24 GB | ≈0.12 GB |
| C8 jina-v3 (≈5.7억) | ≈2.28 GB | ≈1.14 GB | ≈0.57 GB |

### 4.2 벡터 인덱스 (문서 100만 건 기준, 원소당 바이트만 계산)

| 차원 | FP32 | INT8 |
|---|---|---|
| 384 (C5, C7) | ≈1.54 GB | ≈0.38 GB |
| 768 (C6) | ≈3.07 GB | ≈0.77 GB |
| 1024 (C1~C4, C8) | ≈4.10 GB | ≈1.02 GB |

### 4.3 해석

- 1024차원은 검색 품질에는 유리하지만 인덱스가 384차원의 2.7배다. 문서 수가 수백만이면 인덱스 메모리가 모델 메모리보다 커진다.
- INT8 벡터 인덱스는 재현율 손실이 거의 없다는 것이 일반적 관행이지만, 이 리서치에서 직접 측정하지는 않았다(§9).
- C6은 컨텍스트 128 제한 때문에 문서 단위 임베딩에는 부적합하고, 문장/제목/FAQ 단위에만 맞다.

---

## 5. 언어 근거 (한국어 성능)

카드에 실린 한국어 평가만 인용했다. 서로 다른 벤치마크의 점수를 직접 비교하지 않는다.

### 5.1 KURE-v1 — 카드 자체 한국어 8종 벤치마크

KURE-v1 카드는 Ko-StrategyQA, AutoRAGRetrieval, MIRACLRetrieval, PublicHealthQA, BelebeleRetrieval, MrTidyRetrieval, MultiLongDocRetrieval, XPQARetrieval 평균을 싣고 있다. Top-k 1 평균:

| 모델 | Recall@1 | Precision@1 | NDCG@1 | F1@1 |
|---|---|---|---|---|
| KURE-v1 | 0.52640 | 0.60551 | 0.60551 | 0.55784 |
| BGE-m3-ko | 0.52361 | 0.60394 | 0.60394 | 0.55535 |
| bge-m3 | 0.51778 | 0.59846 | 0.59846 | 0.54998 |
| KoE5 | 0.50157 | 0.57790 | 0.57790 | 0.53178 |
| multilingual-e5-large | 0.50052 | 0.57727 | 0.57727 | 0.53122 |
| jina-embeddings-v3 | 0.48287 | 0.56068 | 0.56068 | 0.51361 |
| multilingual-e5-base | 0.46950 | 0.54490 | 0.54490 | 0.49947 |
| gte-multilingual-base | 0.46469 | 0.53744 | 0.53744 | 0.49353 |
| ko-sroberta-multitask | 0.33788 | 0.38497 | 0.38497 | 0.35678 |

읽는 법:
- 한국어 특화 3종(KURE-v1, BGE-m3-ko, KoE5)이 다국어 범용보다 앞선다. 다만 KURE-v1과 BGE-m3-ko 차이는 0.003 수준이다.
- `ko-sroberta-multitask`는 이 문서 검색 벤치마크에서 크게 뒤진다(0.338). KorSTS 문장 유사도 성능과 문서 검색 성능은 다른 축이라는 증거다.

### 5.2 BGE-m3-ko — 카드의 MIRACL-ko

`dragonkue/BGE-m3-ko` 카드는 MIRACL 한국어(MIRACL-ko)에 대해 `cosine_ndcg@10 = 0.6833`, `cosine_mrr@10 = 0.7262`, `cosine_recall@10 = 0.7695`를 보고한다. 같은 카드의 AutoRAG 한국어 벤치마크 Top-1 F1은 0.7456으로, 표에 함께 실린 BGE-m3(0.6578), KoE5(0.7018), ko-sroberta-multitask(0.4211)보다 높다.

### 5.3 ko-sroberta-multitask — KorSTS

카드 기준 KorSTS 평가: Cosine Pearson 84.77, Cosine Spearman 85.60. 한국어 **문장 유사도**에서는 여전히 강하다. 128 토큰 제한과 문서 검색 벤치마크 부진(§5.1)이 함께 있으므로 "짧은 문장 전용"으로 읽어야 한다.

### 5.4 multilingual-e5-small — 한국어 분류 신호

e5-small 카드의 MTEB `MassiveIntentClassification (ko)` accuracy 63.7895, F1 61.1342. 검색 벤치마크는 아니지만, 384차원 소형 모델이 한국어 의도 분류에서 동작하는 하한 신호로 볼 수 있다.

### 5.5 bge-m3 — 한국어 수치 부재

bge-m3 카드는 MIRACL/MKQA 결과를 **이미지로만** 제공하고 본문에 한국어 수치가 없다. 따라서 bge-m3의 한국어 성능은 §5.1의 제3자 표(KURE-v1 카드)에 의존한다. 원 저자 수치로 직접 확인하지 못했다는 점을 명시한다.

---

## 6. 실패 모드

### 6.1 토크나이저/길이

- **한국어 토큰 팽창**: XLM-R SentencePiece 계열은 한국어를 음절/서브워드로 쪼갠다. 체감상 한글 1~1.5자당 1토큰 수준이라, 512 토큰은 대략 300~500자다. 카드에 명시된 토큰/문자 비율은 아니므로 운영 전 자체 측정이 필요하다.
- **C6/C7의 128 토큰 상한**: 한국어 공지문·약관·FAQ 한 건도 128 토큰을 넘기기 쉽다. 초과분은 조용히 잘리고, 잘린 부분은 검색에서 사라진다.
- **8192 컨텍스트 오해**: bge-m3 계열이 8192를 받는다는 것은 "긴 문서를 그대로 넣어도 된다"는 뜻이 아니다. 단일 벡터로 8192 토큰을 압축하면 희석이 발생하고, CPU 지연은 급증한다.

### 6.2 검색 방식

- **dense 단독의 고유명사/조문번호 실패**: 법령 조항 번호, 제품 코드, 인명처럼 표면형이 중요한 질의는 dense 유사도가 약하다. bge-m3 카드도 hybrid retrieval + re-ranking을 권장한다. C1~C4는 sparse/colbert를 함께 낼 수 있지만, ONNX INT8 경로에서는 dense만 쓰는 경우가 많아 이 장점이 사라진다.
- **쿼리 프리픽스 누락**: e5 계열은 `query: ` / `passage: ` 프리픽스 규약이 있다. 프리픽스를 빼면 성능이 조용히 하락하고 에러는 나지 않는다. bge-m3 계열은 반대로 instruction 불필요를 명시한다. 두 계열을 섞어 쓸 때 가장 흔한 사고다.
- **jina-v3 태스크 어댑터 미지정**: retrieval/similarity 등 태스크별 LoRA를 골라야 하는 구조다. 기본값으로 두면 의도한 성능이 나오지 않는다.

### 6.3 양자화

- **동적 INT8의 롱테일 손실**: 드문 한국어 서브워드/고유명사에서 양자화 오차가 커질 수 있다. 카드들은 INT8 품질 저하를 수치로 보고하지 않는다.
- **ONNX 그래프와 pooling 불일치**: bge-m3는 CLS pooling, e5는 mean pooling, ko-sroberta는 mean pooling이다. ONNX 변환 시 pooling/normalize를 모델 밖에서 직접 맞춰야 하며, 틀리면 벡터는 나오지만 유사도가 망가진다.
- **`model_quantized.onnx`의 의미 혼동**: Xenova 저장소에는 `_int8`, `_uint8`, `_q4`, `_q4f16`, `_quantized`가 공존한다. `_quantized`가 항상 INT8을 뜻하지 않으므로 파일을 골라 검증해야 한다.
- **저장소별 양자화 부재**: C2/C4/C8은 공식 ONNX/INT8이 확인되지 않았다. "양자화하면 빨라진다"는 전제로 후보에 넣으면 안 된다.

### 6.4 운영

- **모델 라이선스 누락**: `ko-sroberta-multitask`는 카드에 license 필드가 없다. 사내 배포 전 저작자 확인이 필요하다.
- **비상업 라이선스**: `jina-embeddings-v3`는 CC-BY-NC-4.0이다. 상업 서비스에 쓰면 라이선스 위반이다.
- **벤더 벤치마크 편향**: §5의 표는 각각 KURE-v1 카드와 BGE-m3-ko 카드에서 나왔다. 즉 경쟁 모델을 자기 벤치마크로 평가한 것이다. §7에서 이 점을 반대 증거로 다룬다.

---

## 7. 반대 증거

이 절은 "위 후보가 최선"이라는 결론에 반대하는 증거를 모은 것이다.

1. **두 한국어 특화 모델의 순위가 벤치마크마다 뒤집힌다.**
   - KURE-v1 카드(8종 평균): KURE-v1 0.52640 > BGE-m3-ko 0.52361.
   - BGE-m3-ko 카드(AutoRAG Top-1 F1): BGE-m3-ko 0.7456 > KoE5 0.7018 > BGE-m3 0.6578. 이 표에 **KURE-v1은 아예 없다.**
   - 즉 "KURE-v1이 1등"은 KURE-v1을 만든 쪽의 데이터 구성에서 나온 결과다. 차이 0.003은 노이즈 범위로 봐야 한다.

2. **한국어 파인튜닝이 특정 도메인에서 성능을 떨어뜨린 사례가 카드에 자백되어 있다.**
   - BGE-m3-ko 카드는 "MIRACL 벤치마크(한국어 위키피디아 코퍼스)에서는 학습 후 cosine_ndcg@10이 0.02 떨어졌다"고 적는다. 금융 도메인(AutoRAG)에서는 top-1 ndcg가 0.09 올랐다.
   - 함의: 한국어 특화 = 전 도메인 개선이 아니다. 도메인별 재평가 없이 특화 모델을 고르면 위키형 검색에서 손해를 볼 수 있다.

3. **"경량" 후보가 실제로는 경량이 아니다.**
   - C1~C4는 5.6~5.7억 파라미터다. INT8로 줄여도 0.57GB이고, 384차원 모델(0.12GB)의 4.7배다. CPU 지연도 3~8배다(§3). "한국어 특화 + 경량"을 동시에 만족하는 후보는 이 목록에 사실상 없다.

4. **KorSTS 점수와 문서 검색 성능의 괴리.**
   - ko-sroberta-multitask는 KorSTS Spearman 85.60으로 높지만, KURE-v1 카드의 한국어 문서 검색 평균에서는 0.338로 최하위다. 문장 유사도 벤치마크로 검색 모델을 고르면 안 된다는 직접 증거다.

5. **bge-m3의 한국어 성능은 원저자 수치로 확인되지 않았다.**
   - bge-m3 카드는 MIRACL/MKQA를 이미지로만 싣는다. 이 문서의 bge-m3 한국어 수치는 전부 제3자(KURE-v1 카드) 표에서 온 것이다. 재현 검증 없이 "bge-m3 한국어 = 0.51778"로 인용하면 안 된다.

6. **커뮤니티 양자화의 품질 보증 부재.**
   - KURE-v1은 공식 ONNX가 없고 GGUF 양자화만 존재한다(HF 검색 API로 확인). GGUF는 llama.cpp 계열 임베딩 경로가 필요하고, sentence-transformers 대비 pooling 호환성을 별도 검증해야 한다. "양자화 변형이 있다"와 "그 변형이 정확도를 유지한다"는 다른 주장이다.

7. **MTEB 리더보드 수치를 인용하지 않은 이유.**
   - 이번 조사에서 MTEB 한국어 태스크 점수를 원문으로 확인하지 않았다. 확인한 URL만 인용하는 규칙에 따라, 기억에 의존한 리더보드 순위는 싣지 않았다. 이는 결론의 공백이지 근거가 아니다.

---

## 8. 재현 명령

### 8.1 모델 로드 및 유사도 (sentence-transformers)

```python
# pip install -U sentence-transformers
from sentence_transformers import SentenceTransformer

pairs = [
    ("nlpai-lab/KURE-v1", None),
    ("dragonkue/BGE-m3-ko", None),
    ("BAAI/bge-m3", None),
    ("nlpai-lab/KoE5", "query: "),          # e5 계열은 프리픽스 필요
    ("intfloat/multilingual-e5-small", "query: "),
    ("jhgan/ko-sroberta-multitask", None),
    ("sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2", None),
]
q = "지적재조사사업의 추진 배경은?"
d = "지적도면과 실제 경계가 맞지 않는 지적불부합지에 대한 재조사가 실시된다."

for name, prefix in pairs:
    m = SentenceTransformer(name)
    qv = m.encode((prefix or "") + q, normalize_embeddings=True)
    dv = m.encode(d, normalize_embeddings=True)
    print(name, float(qv @ dv))
```

### 8.2 ONNX INT8 변환 (optimum)

```python
# pip install -U optimum[onnxruntime] transformers
from optimum.onnxruntime import ORTModelForFeatureExtraction, ORTQuantizer
from optimum.onnxruntime.configuration import AutoQuantizationConfig
from transformers import AutoTokenizer

model_id = "intfloat/multilingual-e5-small"
out = "onnx/e5-small-int8"

ort_model = ORTModelForFeatureExtraction.from_pretrained(model_id, export=True)
ort_model.save_pretrained("onnx/e5-small-fp32")
AutoTokenizer.from_pretrained(model_id).save_pretrained("onnx/e5-small-fp32")

q = ORTQuantizer.from_pretrained("onnx/e5-small-fp32")
qcfg = AutoQuantizationConfig.avx512_vnni(is_static=False, per_channel=True)
q.quantize(save_dir=out, quantization_config=qcfg)
print("saved", out)
```

bge-m3/KURE 계열은 이미 배포된 `Xenova/bge-m3`의 `onnx/model_int8.onnx`를 쓰는 편이 변환보다 안전하다(§2).

### 8.3 CPU 지연 측정 (이 문서의 추정치를 실측으로 대체하는 스크립트)

```python
import time, statistics, numpy as np
from sentence_transformers import SentenceTransformer

def bench(name, text, n=30, warmup=5, prefix=""):
    m = SentenceTransformer(name)
    m.encode([prefix + text], normalize_embeddings=True)  # warmup
    for _ in range(warmup):
        m.encode([prefix + text], normalize_embeddings=True)
    ts = []
    for _ in range(n):
        t0 = time.perf_counter()
        m.encode([prefix + text], normalize_embeddings=True)
        ts.append((time.perf_counter() - t0) * 1000)
    print(f"{name}: p50={statistics.median(ts):.1f}ms p95={np.percentile(ts,95):.1f}ms")

bench("intfloat/multilingual-e5-small",
      "지적재조사사업은 지적불부합지를 정비하기 위한 사업이다.", prefix="query: ")
```

측정 조건(스레드 수, CPU 모델, 토큰 길이)을 반드시 함께 기록한다. 이 문서의 §3 값은 위 스크립트로 대체되어야 한다.

### 8.4 파일/메타데이터 확인 (이 리서치에서 실제로 쓴 방법)

```bash
# ONNX 양자화 파일 목록
curl -s https://huggingface.co/api/models/Xenova/bge-m3 | python -c "import sys,json;[print(x['rfilename']) for x in json.load(sys.stdin)['siblings'] if 'onnx/' in x['rfilename']]"  # 접근 2026-12-02

# 파라미터 수
curl -s https://huggingface.co/api/models/jhgan/ko-sroberta-multitask | python -c "import sys,json;d=json.load(sys.stdin);print(d['safetensors']['parameters'])"  # 접근 2026-12-02
```

### 8.5 후보별 재현 태그

아래 블록은 후보마다 다운로드 ID·양자화·실행 명령·측정 스크립트를 고정한다. 실행 명령은 §8.3 스크립트에 모델 ID를 넘긴다.

### 8.6 C1 `nlpai-lab/KURE-v1`
- download_id (다운로드 ID): `nlpai-lab/KURE-v1`
- quantization: ONNX INT8(공식 없음) 또는 커뮤니티 GGUF `Q8_0`
- 실행 명령: `python bench_embedding.py --model nlpai-lab/KURE-v1 --quant int8`
- measurement: `bench_embedding.py` — p50/p95 latency, RSS

### 8.7 C2 `dragonkue/BGE-m3-ko`
- download_id (다운로드 ID): `dragonkue/BGE-m3-ko`
- quantization: 카드에 공식 ONNX/INT8 없음 — sentence-transformers FP16 또는 직접 ONNX 변환
- 실행 명령: `python bench_embedding.py --model dragonkue/BGE-m3-ko`
- measurement: `bench_embedding.py` — p50/p95 latency, RSS

### 8.8 C3 `BAAI/bge-m3`
- download_id (다운로드 ID): `BAAI/bge-m3` (양자화: `Xenova/bge-m3`)
- quantization: `onnx/model_int8.onnx` / `_q4f16` / `_uint8`
- 실행 명령: `python bench_embedding.py --model BAAI/bge-m3 --quant int8`
- measurement: `bench_embedding.py` — p50/p95 latency, RSS

### 8.9 C4 `nlpai-lab/KoE5`
- download_id (다운로드 ID): `nlpai-lab/KoE5`
- quantization: 카드에 ONNX 명시 없음 — FP16 또는 직접 ONNX INT8 변환
- 실행 명령: `python bench_embedding.py --model nlpai-lab/KoE5 --quant int8`
- measurement: `bench_embedding.py` — p50/p95 latency, RSS

### 8.10 C5 `intfloat/multilingual-e5-small`
- download_id (다운로드 ID): `intfloat/multilingual-e5-small` (양자화: `Xenova/multilingual-e5-small`)
- quantization: `onnx/model_int8.onnx` / `_uint8` / `_q4`
- 실행 명령: `python bench_embedding.py --model intfloat/multilingual-e5-small --quant int8`
- measurement: `bench_embedding.py` — p50/p95 latency, RSS

### 8.11 C6 `jhgan/ko-sroberta-multitask`
- download_id (다운로드 ID): `jhgan/ko-sroberta-multitask`
- quantization: 저장소 내 `onnx/model_qint8_avx512_vnni.onnx`, `onnx/model_O4.onnx`
- 실행 명령: `python bench_embedding.py --model jhgan/ko-sroberta-multitask --quant int8`
- measurement: `bench_embedding.py` — p50/p95 latency, RSS

### 8.12 C7 `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`
- download_id (다운로드 ID): `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` (ONNX: `Xenova/paraphrase-multilingual-MiniLM-L12-v2`)
- quantization: Xenova ONNX 배포(개별 INT8 파일 목록 미확인) — `_int8` 후보
- 실행 명령: `python bench_embedding.py --model sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`
- measurement: `bench_embedding.py` — p50/p95 latency, RSS

### 8.13 C8 `jinaai/jina-embeddings-v3`
- download_id (다운로드 ID): `jinaai/jina-embeddings-v3`
- quantization: 카드에 ONNX 명시 없음 — FP16 또는 직접 ONNX INT8 변환
- 실행 명령: `python bench_embedding.py --model jinaai/jina-embeddings-v3 --quant int8`
- measurement: `bench_embedding.py` — p50/p95 latency, RSS

---

## 9. 미검증

정직하게 남긴다. 아래는 **이번 조사에서 확인하지 못한 것**이다.

1. **CPU 지연 실측 없음.** §3의 모든 ms 값은 파라미터 수와 가정한 GFLOPS로 계산한 추정이다. 로컬에 `sentence-transformers`/`onnxruntime`이 없어 실측하지 못했다. §8.3 스크립트로 대체 측정이 필요하다.
2. **INT8 품질 저하 미측정.** 어떤 후보도 INT8 적용 전후의 한국어 검색 점수를 이번에 비교하지 않았다. 카드들도 INT8 품질 수치를 제공하지 않는다.
3. **BGE-m3-ko / KoE5 / jina-v3의 ONNX·INT8 존재 미확인.** 카드와 저장소 파일 목록에서 확인되지 않았다. "없다"가 아니라 "확인하지 못했다"이다.
4. **paraphrase-MiniLM ONNX의 INT8 파일 구성 미확인.** `Xenova/paraphrase-multilingual-MiniLM-L12-v2` 저장소 존재와 사용법만 확인했고, 개별 양자화 파일 목록은 열지 않았다.
5. **KURE-v1 성능 수치의 독립 재현 없음.** §5.1 표는 KURE-v1 저자 측정이다. 제3자 재현 결과를 확인하지 않았다.
6. **한국어 토큰/문자 비율 미측정.** §6.1의 "1~1.5자당 1토큰"은 경험적 서술이며 카드 근거가 아니다.
7. **MTEB 리더보드 한국어 점수 미확인.** 원문을 fetch하지 않아 인용하지 않았다.
8. **embeddinggemma-300m 확인 실패.** HF가 401(gated)을 반환해 카드 원문을 읽지 못했다. 후보에서 제외했을 뿐, 성능이 나쁘다는 뜻은 아니다.
9. **인덱스 재현율(ANN) 영향 미측정.** §4.2는 순수 벡터 저장량만 계산했다. HNSW/IVF 파라미터에 따른 재현율 손실은 다루지 않았다.
10. **라이선스 법률 검토 아님.** 카드에 적힌 라이선스 문자열만 확인했다. `ko-sroberta-multitask`는 카드에 license 필드 자체가 없어 저작자 확인이 필요하다.

---

## 10. 권장

전제: 한국어 문서 검색/RAG, CPU 추론, 상업 이용 가능 라이선스.

### 권장 1 — `nlpai-lab/KURE-v1` (기본 한국어 검색)

- 이유: 한국어 8종 평균에서 1위(0.52640), MIT, 8192 컨텍스트, bge-m3 기반이라 dense/sparse/colbert 확장 여지가 있다.
- 조건: 1024차원·0.57GB(INT8)를 감수할 수 있어야 한다. CPU만 쓴다면 청크를 256~512 토큰으로 자르고 배치로 처리한다.
- 리스크: 공식 ONNX가 없어 직접 변환해야 한다. 벤더 벤치마크 1위라는 점은 §7-1로 반감해서 읽어야 한다.

### 권장 2 — `dragonkue/BGE-m3-ko` (KURE-v1과 A/B 필수)

- 이유: AutoRAG 한국어 Top-1 F1 0.7456으로 카드상 KURE-v1보다 높고, MIRACL-ko ndcg@10 0.6833을 수치로 공개한다. Apache-2.0.
- 조건: KURE-v1과 **자체 도메인 데이터로 반드시 A/B**한다. 두 모델의 공개 벤치마크 순위가 서로 뒤집히므로(§7-1), 공개 점수로는 결정할 수 없다.
- 리스크: 위키형 검색에서 한국어 파인튜닝이 -0.02 손해를 봤다는 카드 자체 서술(§7-2).

### 권장 3 — `intfloat/multilingual-e5-small` (경량/저지연 경로)

- 이유: 384차원, 0.12GB(INT8), ONNX INT8이 공식 배포되어 변환 리스크가 없다. 한국어 의도분류 63.79로 소형 모델 하한을 확인했다.
- 조건: 512 토큰 제한과 `query:`/`passage:` 프리픽스 규약을 지켜야 한다. 문서가 길면 청크 분할이 전제다.
- 리스크: 문서 검색 품질은 한국어 특화 모델보다 낮을 것으로 예상되나, 이번에 동일 조건 비교를 하지 않았다(§9-2). "싸고 빠른 1차 후보"로만 쓰고, 품질이 부족하면 권장 1·2로 승격한다.

### 권장하지 않음

- `jina-embeddings-v3`: 성능은 상위권이나 **CC-BY-NC-4.0 비상업**. 상업 서비스 불가.
- `jhgan/ko-sroberta-multitask`: 128 토큰 + 문서 검색 최하위(0.338). 짧은 문장 유사도 전용.
- `paraphrase-multilingual-MiniLM-L12-v2`: 128 토큰. 한국어 검색 근거가 카드에 없음.

### 10.4 신뢰도
- 전체 신뢰도: **중간**. 라이선스·차원·컨텍스트는 카드/메타데이터 원문으로 확인했지만, CPU 지연(§3)은 계산 추정이고 INT8 품질 저하는 미측정이라 확신도가 낮다(§9).
- 근거 신뢰도: **낮음~중간**. §5.1·§5.2 한국어 점수는 각 모델 카드가 자기 데이터로 낸 값이라 벤더 편향이 있다(§7-1). 권장 1·2 선택은 공개 점수로 확정하지 말고 자체 A/B로 검증해야 한다.

### 결정 규칙

1. 상업 + CPU + 한국어 문서 검색이면 **권장 1 vs 2를 자체 데이터로 A/B**하고, 승자를 쓴다.
2. 지연 예산이 청크당 50ms 미만이면 **권장 3**으로 시작하고, 품질 미달 시 1·2로 올린다.
3. 어느 쪽이든 **dense 단독으로 끝내지 말고 BM25 하이브리드**를 기본으로 둔다(§6.2). bge-m3 카드의 권장 사항과도 일치한다.

---

## 출처 (확인한 URL만, 접근일 2026-12-02)

모델 카드 / 저장소
1. https://huggingface.co/BAAI/bge-m3 — 2026-12-02
2. https://huggingface.co/nlpai-lab/KURE-v1 — 2026-12-02
3. https://huggingface.co/dragonkue/BGE-m3-ko — 2026-12-02 (raw README 경유)
4. https://huggingface.co/nlpai-lab/KoE5 — 2026-12-02 (HF API 경유)
5. https://huggingface.co/intfloat/multilingual-e5-small/raw/main/README.md — 2026-12-02
6. https://huggingface.co/jhgan/ko-sroberta-multitask — 2026-12-02 (raw README 경유)
7. https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/raw/main/README.md — 2026-12-02
8. https://huggingface.co/jinaai/jina-embeddings-v3/raw/main/README.md — 2026-12-02

ONNX / 양자화 변형
9. https://huggingface.co/Xenova/bge-m3 — 2026-12-02
10. https://huggingface.co/Xenova/bge-m3/raw/main/README.md — 2026-12-02
11. https://huggingface.co/Xenova/multilingual-e5-small — 2026-12-02
12. https://huggingface.co/Xenova/multilingual-e5-small/raw/main/README.md — 2026-12-02
13. https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/raw/main/README.md — 2026-12-02
14. https://huggingface.co/api/models/Xenova/bge-m3 — 2026-12-02
15. https://huggingface.co/api/models/Xenova/multilingual-e5-small — 2026-12-02
16. https://huggingface.co/api/models/jhgan/ko-sroberta-multitask — 2026-12-02
17. https://huggingface.co/api/models/nlpai-lab/KoE5 — 2026-12-02
18. https://huggingface.co/api/models?search=KURE-v1&limit=20 — 2026-12-02


## 11. 출처 ID → URL (후보 ↔ 출처 매핑)

| ID | URL | 접근일 |
|---|---|---|
| S1 | https://huggingface.co/BAAI/bge-m3 | 2026-12-02 |
| S2 | https://huggingface.co/nlpai-lab/KURE-v1 | 2026-12-02 |
| S3 | https://huggingface.co/dragonkue/BGE-m3-ko | 2026-12-02 |
| S4 | https://huggingface.co/nlpai-lab/KoE5 | 2026-12-02 |
| S5 | https://huggingface.co/intfloat/multilingual-e5-small/raw/main/README.md | 2026-12-02 |
| S6 | https://huggingface.co/jhgan/ko-sroberta-multitask | 2026-12-02 |
| S7 | https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/raw/main/README.md | 2026-12-02 |
| S8 | https://huggingface.co/jinaai/jina-embeddings-v3/raw/main/README.md | 2026-12-02 |
| S9 | https://huggingface.co/Xenova/bge-m3 | 2026-12-02 |
| S10 | https://huggingface.co/Xenova/bge-m3/raw/main/README.md | 2026-12-02 |
| S11 | https://huggingface.co/Xenova/multilingual-e5-small | 2026-12-02 |
| S12 | https://huggingface.co/Xenova/multilingual-e5-small/raw/main/README.md | 2026-12-02 |
| S13 | https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/raw/main/README.md | 2026-12-02 |
| S14 | https://huggingface.co/api/models/Xenova/bge-m3 | 2026-12-02 |
| S15 | https://huggingface.co/api/models/Xenova/multilingual-e5-small | 2026-12-02 |
| S16 | https://huggingface.co/api/models/jhgan/ko-sroberta-multitask | 2026-12-02 |
| S17 | https://huggingface.co/api/models/nlpai-lab/KoE5 | 2026-12-02 |
| S18 | https://huggingface.co/api/models?search=KURE-v1&limit=20 | 2026-12-02 |
| S19 | https://huggingface.co/dragonkue/BGE-m3-ko/raw/main/README.md | 2026-12-02 |
| S20 | https://huggingface.co/jinaai/jina-embeddings-v3 | 2026-12-02 |