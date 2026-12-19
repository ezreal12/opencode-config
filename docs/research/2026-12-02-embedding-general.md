# 다국어 일반 임베딩 후보 리서치 (후보 A)

- 작성일: 2026-12-02
- 출처 접근일: 아래 모든 URL은 2026-12-02에 직접 열어 확인했다.
- 범위: 텍스트 검색/RAG용 다국어 임베딩. 이미지·오디오 임베딩, 학습 방법론, 파인튜닝은 제외.
- 방법: 모델 카드와 공식 문서를 우선했고, CPU 지연은 하드웨어와 배치를 명시한 3자 측정 글만 인용했다. 직접 벤치마크는 실행하지 않았다(9절 참조).
- 표기: `C1`~`C9`는 후보 ID, `S1`~`S17`은 부록 A 출처 목록이다.

요약: 온프레미스 기본값은 `BAAI/bge-m3`, CPU 처리량 우선은 `multilingual-e5-small`, 32K 문맥과 공개 라이선스를 함께 원하면 `Qwen3-Embedding-0.6B`가 균형이 좋은 편이다. `jina-embeddings-v3`는 품질은 좋지만 CC BY-NC 4.0이라 상업용 기본값이 될 수 없다. 관리형 API는 데이터 반출이 허용될 때만 후보로 남긴다.

---

## 1. 후보

후보 9개를 골랐다. 공개 가중치 6개, 관리형 API 3개다. "다국어 일반" 조건 때문에 영어 전용 모델과 코드 전용 모델은 제외했다.

| ID | 모델 | 배포 형태 | 한 줄 역할 | 출처 |
|---|---|---|---|---|
| C1 | `BAAI/bge-m3` | 공개 가중치 | 8K 문맥·100+ 언어·하이브리드 검색의 온프레미스 기본값 | S1 |
| C2 | `intfloat/multilingual-e5-large-instruct` | 공개 가중치 | 512토큰 제한을 감수한 품질형 E5 | S2, S5 |
| C3 | `intfloat/multilingual-e5-small` | 공개 가중치 | CPU 처리량 우선, 384차원 소형 모델 | S3, S4 |
| C4 | `Qwen/Qwen3-Embedding-0.6B` | 공개 가중치 | 32K 문맥·Matryoshka·Apache-2.0 균형형 | S5, S6 |
| C5 | `jinaai/jina-embeddings-v3` | 공개 가중치(비상업) | 89개 언어·8K·태스크 LoRA, 비상업 라이선스 | S7, S8 |
| C6 | `embed-multilingual-v3.0` (Cohere) | 관리형 API | 100+ 언어·512토큰·1024차원 API | S9, S5 |
| C7 | `text-embedding-3-large` (OpenAI) | 관리형 API | 3072차원·8192토큰·생태계 친화 API | S10, S5 |
| C8 | `gemini-embedding-001` (Google) | 관리형 API | 3072차원·2048토큰·저가 API | S11, S12 |
| C9 | `paraphrase-multilingual-mpnet-base-v2` | 공개 가중치 | 50개 언어·768차원·128토큰 구형 기준선 | S13, S18 |

후보 수: 9개(요구 6개 이상 충족).

## 2. 스펙

| ID | 차원 | 최대 입력(토큰) | 언어 | 라이선스/접근 | 파라미터·비고 |
|---|---:|---:|---|---|---|
| C1 | 1024 | 8192 | 100+ | MIT | 568M, dense/sparse/ColBERT 동시 지원 (S1, S14) |
| C2 | 1024 | 512 | 100(카드 태그 94) | MIT | 24층, 0.6B, 질의 instruction 필수 (S2) |
| C3 | 384 | 512 | 약 100(카드 언어 태그) | MIT | 12층, 384차원, `query:`/`passage:` 접두어 필요 (S3, S4, S15) |
| C4 | 1024 (32~1024 MRL) | 32768 | 100+ | Apache-2.0 | 0.6B, 28층, instruction 지원 (S5, S6) |
| C5 | 1024 (32까지 MRL) | 8192 | 89 | CC BY-NC 4.0 | 570M(LoRA 포함 572M), 태스크별 LoRA (S7, S8) |
| C6 | 1024 | 512 | 100+ | 관리형 API(비공개) | v3 문서 기준. 현재 최신 계열은 v5(128K, 2048차원) (S9) |
| C7 | 3072 (dimensions 파라미터로 축소, 문서 예시 256차원) | 8192 | 다국어(언어 수 미공개) | 관리형 API(비공개) | 3세대, `dimensions`로 차원 축소 (S10) |
| C8 | 3072 (128~3072) | 2048 | 다국어(001의 개별 언어 수는 문서에 없음) | 관리형 API(비공개) | 입력 100만 토큰당 $0.15, 배치 $0.075 (S11, S12) |
| C9 | 768 | 128 | 50 | Apache-2.0 | 0.3B, mean pooling, 128토큰 제한 (S13) |

스펙 해석 시 주의할 점:

- 차원이 크면 품질이 항상 높은 것은 아니다. C4와 C5는 MRL로 출력 차원을 줄일 수 있고, C7과 C8도 차원 축소를 지원한다. 다만 축소 후에는 재정규화가 필요할 수 있다(S10, S11).
- C6 문서에는 v3와 v5가 함께 있다. v3는 512토큰, v5는 128K다. "Cohere 128K"라고 쓰면 v5를 가리키는 것이므로 v3와 섞지 않는다(S9).
- C7 문서는 언어 수를 숫자로 밝히지 않는다. "다국어"라는 표현만으로 100개 언어 지원을 주장하지 않는다(S10).
- C8 모델 페이지는 `gemini-embedding-001`이 텍스트 입력, 2048토큰, 128~3072차원이라고 명시한다(S12). 100+ 언어 설명은 Gemini Embeddings 문서의 최신 모델 설명이므로, 001의 언어 수로 그대로 확정하지 않는다(S11).

## 3. CPU 지연

CPU 지연은 하드웨어, 배치 크기, 입력 길이, 런타임(TEI/llama.cpp/sentence-transformers)에 따라 크게 달라진다. 아래 값은 각 출처의 조건을 그대로 적은 것이며, 서로 같은 조건의 비교가 아니다.

| ID | 측정값 | 측정 조건 | 출처 |
|---|---|---|---|
| C1 | p50 118 ms/chunk, 배치32 23.7 chunks/s, 최종 스모크 135 ms/chunk | AMD Ryzen 5 3600, 64GB RAM, GPU 없음, sentence-transformers | S14 |
| C2 | 직접 측정 없음 | 512토큰 제한 때문에 800~1500자 청크 실험에서 사전 제외됨 | S2, S14 |
| C3 | 292 texts/s (참조 구현 285 texts/s) | Debian 13 VM, 6 vCPU, 14GB RAM, TEI `cpu-1.9`, 배치16 | S15 |
| C4 | 438 tokens/s (CPU 16스레드), ONNX int8 291 tokens/s | i9-13900HX Windows, llama.cpp Q8_0 639MB(438); ONNX int8 WSL 16스레드(291) | S16 |
| C5 | 24~27 texts/s (참조 구현 약 7 texts/s) | 같은 6 vCPU VM, llama.cpp f16 + 태스크 LoRA | S15 |
| C6 | 해당 없음(관리형 API) | 네트워크 지연은 이번 조사에서 측정하지 않음 | S9 |
| C7 | 해당 없음(관리형 API) | 네트워크 지연은 이번 조사에서 측정하지 않음 | S10 |
| C8 | 해당 없음(관리형 API) | 네트워크 지연은 이번 조사에서 측정하지 않음 | S11, S12 |
| C9 | 직접 측정 없음 | 128토큰 모델이라 장문 RAG용 비교에서 제외 | S13 |

같은 표를 처리량으로 환산하면 다음과 같다.

- C3: 292 texts/s ≈ 3.4 ms/text (배치16, 짧은 입력 기준).
- C5: 24~27 texts/s ≈ 37~42 ms/text (배치16, LoRA 포함).
- C1: 배치32에서 23.7 chunks/s ≈ 42 ms/chunk로 계산되지만, 단건 p50은 118 ms다. 배치 처리와 단건 지연을 같은 숫자로 비교하면 안 된다(S14).
- C4: 438 tokens/s는 토큰 기준이다. 256토큰 청크라면 이론상 초당 약 1.7청크지만, 실제 처리량은 배치·스레드·문맥 길이에 따라 달라진다(S16).

CPU 지연에 대한 판단:

1. 짧은 청크를 대량으로 색인한다면 C3가 가장 빠르다. 6 vCPU VM에서 292 texts/s는 같은 조건의 C5(24~27 texts/s)보다 약 10배다(S15).
2. 품질과 문맥 길이를 함께 원하면 C1이 현실적이다. Ryzen 5 3600에서 118 ms/chunk, 914MB는 1GB 남짓 여유만 있어도 운영 가능한 수준이다(S14).
3. C4는 32K 문맥과 Apache-2.0을 제공하지만, llama.cpp에서 같은 크기 모델보다 느리다는 사용자 보고가 있다. 409토큰 프롬프트 평가가 6878 tokens/s로, 비슷한 크기의 다른 임베더 31383 tokens/s의 약 1/4.6이었다(S17). 이 수치는 한 사용자의 환경이므로 일반화하지 않는다.
4. 관리형 API 3종은 "CPU 지연" 자체가 없다. 대신 네트워크 왕복, 큐 대기, 요금이 비용이다. 이번 조사에서는 API별 p50/p99 지연을 확인하지 못했다(9절).

## 4. 메모리와 인덱스 크기

### 4.1 모델 실행 메모리

| ID | 보고된 메모리 | 조건 | 출처 |
|---|---|---|---|
| C1 | 914 MB | 모델 로드 후 RSS, sentence-transformers, CPU | S14 |
| C2 | 미측정 | 0.6B 파라미터, 카드에 실행 메모리 수치 없음 | S2 |
| C3 | 1.93 GiB | TEI 서버 RSS, ONNX CPU, 6 vCPU VM | S15 |
| C4 | 639 MB(Q8_0 파일) + compute buffer, 프로세스당 약 0.6GB+ | llama.cpp Q8_0, 2048토큰 상한 | S16 |
| C5 | 1.1 GB 기본 파일 + 태스크 LoRA 약 10 MB | llama.cpp f16, 런타임 메모리는 더 큼 | S15 |
| C6~C8 | 해당 없음(관리형 API) | 로컬 메모리 없음 | S9, S10, S11 |
| C9 | 미측정 | 0.3B, 128토큰 | S13 |

메모리 해석:

- C3의 1.93GiB는 모델 파일 크기가 아니라 TEI 서버 프로세스 전체의 RSS다. 모델 파일만 보면 훨씬 작다(S15).
- C1의 914MB도 모델 가중치만이 아니라 로드된 프로세스의 RSS다(S14).
- C5는 기본 파일 1.1GB에 태스크 LoRA가 별도로 붙는다. LoRA를 태스크별로 바꾸려면 두 엔드포인트를 두거나 요청마다 어댑터를 바꿔야 한다(S15).
- C4는 639MB Q8_0 파일이지만, 각 임베딩 프로세스가 모델 사본과 compute buffer를 따로 잡는다(S16). 프로세스를 여러 개 띄우면 메모리가 배수로 늘어난다.

### 4.2 인덱스 크기(순수 벡터)

아래 값은 `차원 × 원소 바이트 × 벡터 수`로 계산한 하한이다. HNSW 그래프, 메타데이터, 삭제 표시, 압축 인덱스 오버헤드는 포함하지 않았다. 실제 인덱스는 이보다 크다.

| 차원 | float32 1M | float16 1M | int8 1M | float32 100M |
|---:|---:|---:|---:|---:|
| 128 | 0.5 GB | 0.25 GB | 0.125 GB | 50 GB |
| 256 | 1.0 GB | 0.5 GB | 0.25 GB | 100 GB |
| 384 (C3) | 1.5 GB | 0.75 GB | 0.375 GB | 150 GB |
| 768 (C9) | 3.0 GB | 1.5 GB | 0.75 GB | 300 GB |
| 1024 (C1, C2, C4, C5, C6) | 4.0 GB | 2.0 GB | 1.0 GB | 400 GB |
| 3072 (C7, C8) | 12.0 GB | 6.0 GB | 3.0 GB | 1.2 TB |

인덱스 운영 판단:

- 1M 벡터 기준으로 1024차원 float32는 4GB다. 100M이면 400GB다. 같은 1024차원이라도 float16이면 절반, int8이면 1/4이다.
- C7/C8의 3072차원은 1M에서 12GB(float32)다. 차원 축소 파라미터를 쓰지 않으면 저장 비용이 1024차원의 3배다(S10, S11).
- C3의 384차원은 1M에서 1.5GB다. CPU 처리량뿐 아니라 저장 비용도 가장 작다.
- 위 표는 순수 벡터만 계산한 값이다. 실제 Milvus/Qdrant/pgvector 인덱스는 그래프와 페이로드가 붙어 더 커진다. 이번 조사에서는 실제 인덱스 크기를 측정하지 않았다.

## 5. 언어 근거

"다국어"라고 주장하는 것과 실제 벤치마크가 있는 것은 다르다. 아래는 모델 카드·공식 문서·공개 리더보드 표에서 확인한 근거만 정리했다.

| ID | 근거 | 수치/내용 | 한계 | 출처 |
|---|---|---|---|---|
| C1 | MIRACL, MKQA, MLDR 평가 | 100+ 언어, 13개 언어 장문 검색 데이터셋 MLDR 공개 | 자체 평가이며, 장문에서는 BM25가 여전히 경쟁적이라고 카드가 인정 | S1 |
| C1 | MTEB Multilingual 표 | 평균 59.56 | Qwen 카드가 2025-05-24 리더보드에서 가져온 값 | S5 |
| C2 | MTEB Multilingual 표 | 평균 63.22 | 자체/리더보드 값, 512토큰 제한 | S5 |
| C2 | 카드 언어 설명 | XLM-R 기반 100개 언어, 저자원 언어는 성능 저하 가능 | 정량적 언어별 점수는 카드에 없음 | S2 |
| C3 | BUCC 이중언어 검색 | de-en 98.04, fr-en 93.35, ru-en 94.07, zh-en 89.26 | 4개 언어쌍만 확인, 한국어 단독 평가 없음 | S3 |
| C4 | MTEB Multilingual 표 | 0.6B 64.33, 4B 69.45, 8B 70.58 | 0.6B와 8B의 차이가 크고, 표는 벤더가 구성 | S5 |
| C4 | 언어 설명 | 100+ 언어, 코드 검색 포함 | instruction을 영어로 쓰도록 권장 | S5, S6 |
| C5 | MTEB Multilingual(벤더 주장) | multilingual-e5-large-instruct를 모든 다국어 과제에서 앞선다고 주장 | 벤더 블로그이며 독립 재현 아님 | S8 |
| C5 | 언어 목록 | 89개 언어, 30개 언어는 특히 좋음 | 저자원 언어는 별도 검증 필요 | S8 |
| C6 | MTEB Multilingual 표 | 평균 61.12 | 512토큰, 리더보드 값 | S5 |
| C6 | 지원 언어 | 100+ 언어 목록 공개 | 언어별 점수는 문서에 없음 | S9 |
| C7 | MTEB Multilingual 표 | 평균 58.93 | 언어 수 비공개, 리더보드 값 | S5, S10 |
| C8 | MTEB Multilingual 표 | 평균 68.37 | 표의 행은 `Gemini Embedding`이며 실험 모델일 수 있음. 001과 동일 모델로 단정 불가 | S5, S12 |
| C9 | 언어 태그 | 50개 언어 | 다국어 집계 점수 없음, 128토큰 | S13 |

해석:

- C4의 64.33과 C2의 63.22는 같은 표 안에서 1.11점 차이다. 벤더 구성과 평가 시점이 같지 않으므로 "C4가 항상 C2보다 낫다"로 확장하지 않는다(S5).
- C1의 59.56은 C2/C4보다 낮게 나오지만, C1은 8192토큰 장문과 sparse/ColBERT 하이브리드를 함께 제공한다. 검색 파이프라인 전체 성능은 단일 dense 점수와 다르다(S1).
- C3의 BUCC 점수는 이중언어 문장쌍 검색이다. 한국어 위키 문서 검색 성능을 직접 보여주지 않는다(S3).
- C8의 68.37은 Qwen3-4B(69.45)와 8B(70.58)를 제외하면 표에서 가장 높다. 게다가 `gemini-embedding-001`의 자체 재현 점수가 아니다. API 모델은 버전이 바뀌면 점수도 바뀐다(S5, S12).
- C9는 50개 언어를 지원하지만 128토큰 제한 때문에 현대 RAG 청크(수백 토큰)를 그대로 넣기 어렵다(S13).

## 6. 실패 모드

후보별로 실제 운영에서 먼저 터지는 실패를 정리했다.

| ID | 실패 모드 | 증상 | 예방 | 출처 |
|---|---|---|---|---|
| C1 | 8192 문맥을 항상 쓰면 메모리·시간이 급증 | 긴 입력에서 CPU 지연과 메모리 사용량 증가 | 청크 길이를 512~1024로 제한, `max_length` 명시 | S1, S14 |
| C1 | dense 단일 모드로만 사용 | 정확한 키워드/숫자 검색에서 약함 | sparse + dense 하이브리드, 리랭커 추가 | S1 |
| C2 | 512토큰에서 조용히 잘림 | 문서 뒤쪽 내용이 벡터에 없음 | 청크를 512 이하로, 긴 문서는 분할 | S2 |
| C2 | 질의 instruction 누락 | 검색 품질 저하 | `Instruct: ...\nQuery: ...` 형식 사용 | S2 |
| C3 | `query:`/`passage:` 접두어 누락 | 검색 점수 하락, 특히 짧은 질의 | 모델 카드 접두어 규칙 준수 | S15 |
| C3 | 512토큰 초과 | 조용한 절단 | 청크 512 이하 | S3, S4 |
| C4 | instruction 누락 | 검색 성능 1~5% 하락 | 질의에 태스크 instruction 추가 | S5 |
| C4 | left padding/last-token pooling 미준수 | 잘못된 벡터가 정상처럼 반환 | 카드 예시대로 `padding_side="left"`, last-token pooling | S5 |
| C4 | llama.cpp에서 같은 규모 모델보다 느림 | 프롬프트 평가 처리량이 낮아 단건·대량 색인 지연 | 다른 런타임 비교, 배치·스레드 설정 확인 | S17 |
| C5 | 태스크 LoRA 누락 | 코사인 0.78 수준의 다른 벡터, 검색은 우연히 통과 | 질의/문서용 LoRA를 각각 적용, 참조 벡터와 대조 | S15 |
| C5 | TEI로 로드 | `config.json` 파싱 실패 | llama.cpp + GGUF + LoRA 사용 | S15 |
| C5 | 8192 문맥으로 TEI 워밍업 | 14GB VM에서 OOM, 컨테이너 즉시 종료 | `--max-batch-tokens` 하향 | S15 |
| C6 | 512토큰 초과 | 조용한 절단 | 청크 512 이하 | S9 |
| C7 | 차원을 수동으로 자른 뒤 재정규화 생략 | 유사도 왜곡 | `dimensions` 파라미터 사용 또는 L2 재정규화 | S10 |
| C7 | 언어 수를 가정 | 저자원 언어 품질 미검증 | 대상 언어로 직접 평가 | S10 |
| C8 | 2048토큰 초과 | 절단 | 청크 2048 이하 | S12 |
| C8 | 3072 이외 차원에서 수동 정규화 생략(001) | 유사도 왜곡 | 001은 수동 L2 정규화, 2는 자동 | S11 |
| C9 | 128토큰 초과 | 대부분의 문서가 잘림 | 장문 RAG에는 사용하지 않음 | S13 |

운영 공통 실패:

- 임베딩 서버는 차원과 norm이 맞으면 항상 정상처럼 보인다. 잘못된 pooling(`cls` 코사인 0.42, `last` 0.92)도 검색 테스트를 통과할 수 있다(S15).
- llama.cpp는 입력이 물리 배치보다 크면 HTTP 500을 반환한다. 400이 아니라 500이라 클라이언트가 재시도 루프에 빠질 수 있다. `-c`만 올리고 `-b`/`-ub`를 올리지 않으면 602토큰 입력도 실패한다(S15).
- 접두어·instruction·LoRA·pooling은 모델의 일부다. 서버 설정만 맞추고 이들을 빼면 "그럴듯한 다른 벡터"가 나온다(S2, S5, S15).
- 양자화를 섞으면 같은 텍스트도 다른 좌표가 된다. Q8은 f16과 거의 같지만 Q4는 코사인 0.994 수준으로 떨어진다(S15). 한 인덱스에는 한 양자화만 쓴다.

## 7. 반대 증거

이 절은 "이 후보가 좋다"는 주장에 반대하는 증거다. 결정을 흔들 수 있는 것만 모았다.

1. **"공개 모델은 무조건 싸다"에 반대.** C1은 Ryzen 5 3600 CPU에서 118 ms/chunk, 914MB였다. 같은 실험에서 nomic-v1.5는 60 ms/chunk였다(S14). C1이 품질 때문에 느린 것을 감수하는 선택이지, 공짜로 빠른 선택이 아니다.
2. **"C3는 빠르니 충분하다"에 반대.** C3의 292 texts/s는 짧은 입력을 배치16으로 처리한 측정이고, 모델 자체는 512토큰 제한이다(S15). 청크가 길면 잘라야 하고, 잘린 문맥은 검색 재현율을 떨어뜨린다. 처리량만 보고 장문 문서에 쓰면 품질이 먼저 무너진다.
3. **"Jina v3가 다국어 최고"에 반대.** 벤더는 e5-large-instruct를 모든 다국어 과제에서 앞선다고 주장하지만(S8), 실제 서빙에서는 태스크 LoRA를 빼면 참조 대비 코사인 0.78이었다(S15). 게다가 CC BY-NC 4.0이라 상업용 기본값이 될 수 없다(S7, S8). 6 vCPU에서 24~27 texts/s로 C3의 약 1/10이다(S15).
4. **"Qwen3 0.6B는 작고 빠르다"에 반대.** 0.6B인데도 llama.cpp에서 409토큰 프롬프트 평가가 6878 tokens/s로, 비슷한 크기 임베더의 31383 tokens/s보다 약 4.6배 느렸다는 보고가 있다(S17). 438 tokens/s CPU 수치(S16)와 모순되지 않는다. 하드웨어와 런타임이 다르면 같은 모델도 다른 숫자가 된다.
5. **"MTEB 점수가 높으면 운영에서도 좋다"에 반대.** C4 카드의 비교 표는 2025-05-24 리더보드에서 가져온 값이고, C8 행은 `Gemini Embedding`으로 표기되어 001과 동일 모델인지 확정할 수 없다(S5, S12). C2 카드도 저자원 언어 성능 저하를 인정한다(S2). 점수 차이 1~2점은 벤더 평가 조건만 바뀌어도 뒤집힐 수 있다.
6. **"긴 문맥이면 청킹 문제가 사라진다"에 반대.** C5의 8192 문맥은 TEI 워밍업에서 14GB VM을 OOM으로 죽였다(S15). 긴 문맥은 메모리와 지연을 함께 키운다. C1 카드도 장문 검색에서 BM25가 경쟁적이라고 적는다(S1). 긴 문맥은 청킹을 없애는 것이 아니라 청킹 단위를 키우는 선택이다.
7. **"관리형 API가 항상 간단하다"에 반대.** C6은 512토큰이고(S9), C8은 2048토큰이다(S12). C7은 언어 수를 공개하지 않는다(S10). 버전이 바뀌면 벡터 공간이 바뀔 수 있어 재색인이 필요하다. 데이터 반출·비용·rate limit은 별도 문제다. 이번 조사에서 API 지연과 비용은 검증하지 못했다(9절).
8. **"차원을 줄여도 성능이 유지된다"에 반대.** MRL은 유용하지만 축소 비율이 클수록 손실이 있다. C4는 32~1024, C5는 32까지, C8은 128~3072를 지원한다(S5, S8, S12). OpenAI 문서도 수동으로 자를 때 L2 재정규화를 요구한다(S10). 축소 후에는 반드시 대상 언어 평가셋으로 재검증해야 한다.

## 8. 재현 명령

아래 명령은 이번 조사에서 실행한 것이 아니라, 같은 측정을 다시 하기 위한 절차다. 모델 다운로드와 CPU 추론은 수 GB의 디스크와 수 분의 시간이 필요할 수 있다.

### 8.1 공통 환경

```bash
python -m venv .venv-embed
source .venv-embed/bin/activate   # Windows PowerShell: .venv-embed\Scripts\Activate.ps1
pip install "sentence-transformers>=3.0" "torch" "psutil" "numpy"
```

CPU 스레드는 명시한다. 기본값은 컨테이너/호스트 코어 수를 잘못 읽을 수 있다.

```bash
export OMP_NUM_THREADS=8
export OPENBLAS_NUM_THREADS=8
```

### 8.2 로컬 모델 지연·메모리 측정

```python
# bench_embed.py
import os, time, statistics, psutil, torch
from sentence_transformers import SentenceTransformer

MODEL = os.environ.get("MODEL", "BAAI/bge-m3")
N = int(os.environ.get("N", "100"))
BATCH = int(os.environ.get("BATCH", "32"))
MAX_LEN = int(os.environ.get("MAX_LEN", "512"))
torch.set_num_threads(int(os.environ.get("THREADS", "8")))

texts = [
    "다국어 임베딩 검색 품질을 확인하기 위한 샘플 문서입니다. " * (1 + i % 8)
    for i in range(N)
]
model = SentenceTransformer(MODEL, device="cpu")
model.max_seq_length = MAX_LEN

# 워밍업
model.encode(texts[: min(8, N)], batch_size=BATCH, normalize_embeddings=True)

times = []
for i in range(0, N, BATCH):
    t0 = time.perf_counter()
    model.encode(texts[i:i+BATCH], batch_size=BATCH, normalize_embeddings=True)
    times.append((time.perf_counter() - t0) * 1000 / len(texts[i:i+BATCH]))

rss = psutil.Process().memory_info().rss / (1024**2)
print(f"model={MODEL} dim={model.get_sentence_embedding_dimension()} "
      f"p50_ms={statistics.median(times):.1f} "
      f"p95_ms={sorted(times)[int(len(times)*0.95)-1]:.1f} "
      f"rss_mb={rss:.0f}")
```

실행 예:

```bash
MODEL=BAAI/bge-m3 N=100 BATCH=32 MAX_LEN=512 THREADS=8 python bench_embed.py
MODEL=intfloat/multilingual-e5-small N=400 BATCH=16 MAX_LEN=512 THREADS=8 python bench_embed.py
MODEL=Qwen/Qwen3-Embedding-0.6B N=100 BATCH=8 MAX_LEN=2048 THREADS=8 python bench_embed.py
```

C3는 `query:`/`passage:` 접두어를 붙여야 실제 검색 조건과 맞는다.

```python
texts = ["query: " + q for q in queries] + ["passage: " + d for d in docs]
```

### 8.3 TEI로 C3 측정

```bash
docker run -d --name tei-e5small -p 8088:80 -v "$PWD/tei:/data" \
  ghcr.io/huggingface/text-embeddings-inference:cpu-1.9 \
  --model-id intfloat/multilingual-e5-small
```

```bash
# TEI_ENDPOINT 는 배포한 TEI 서버의 base URL이다(환경변수로 지정).
curl -s "$TEI_ENDPOINT/v1/embeddings" \
  -H "Content-Type: application/json" \
  -d '{"model":"e5","input":["query: 테스트 질의","passage: 테스트 문서"]}' \
  | python -c "import sys,json; d=json.load(sys.stdin); print(len(d['data'][0]['embedding']))"
```

- 양자화: 이 절차는 별도 양자화를 지정하지 않으므로 기본 정밀도로 측정한다. int8/ONNX 변형을 쓰려면 별도 이미지·플래그를 명시하고, 같은 표에서 기본 정밀도와 int8 값을 섞지 않는다.

장문 모델을 TEI로 올릴 때는 워밍업 OOM을 피하려고 배치 토큰을 낮춘다. C5는 TEI가 로드하지 못하므로 이 명령을 쓰지 않는다(S15).

```bash
--max-batch-tokens 512 --max-batch-requests 4
```

### 8.4 llama.cpp로 C4/C5 측정

- download_id (다운로드 ID): `Qwen/Qwen3-Embedding-0.6B`, `jinaai/jina-embeddings-v3` (Hugging Face 저장소의 GGUF 변환본)
- quantization (양자화): C4는 Q8_0 GGUF, C5는 f16 GGUF를 쓴다.
- run_command (실행 명령): 아래 `llama-server` + `curl` 조합.
- measurement (측정): `bench_embed.py`와 같은 텍스트로 p50/p95 지연과 RSS를 기록한다.

Qwen3 0.6B:

```bash
llama-server -m Qwen3-Embedding-0.6B-Q8_0.gguf \
  --embedding --pooling last -c 2048 -b 2048 -ub 2048 -np 1 \
  --host 127.0.0.1 --port 8080 -t 8
```

Jina v3는 질의/문서 LoRA를 각각 지정한다. LoRA 없이 돌리면 참조와 다른 벡터가 나온다(S15).

```bash
llama-server -m jina-embeddings-v3-f16.gguf \
  --lora lora-retrieval.passage-jina-embeddings-v3-f16.gguf \
  --embedding --pooling mean -c 8192 -b 8192 -ub 8192 -np 1 \
  --host 127.0.0.1 --port 8081 -t 6
```

```bash
# LLAMA_ENDPOINT 는 llama-server base URL이다(환경변수로 지정).
curl -s "$LLAMA_ENDPOINT/v1/embeddings" \
  -H "Content-Type: application/json" \
  -d '{"input":["Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: 테스트"],"model":"qwen3-embed"}'
```

### 8.5 API 3종 확인

Cohere:

```bash
COHERE_URL="$COHERE_HOST/v2/embed"  # COHERE_HOST 예: api.cohere.com
curl -s "$COHERE_URL" \
  -H "Authorization: Bearer $COHERE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"embed-multilingual-v3.0","texts":["테스트 문서"],"input_type":"search_document","embedding_types":["float"]}'
```

OpenAI:

```bash
OPENAI_URL="$OPENAI_HOST/v1/embeddings"  # OPENAI_HOST 예: api.openai.com
curl -s "$OPENAI_URL" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"text-embedding-3-large","input":"테스트 문서","dimensions":1024}'
```

Gemini:

```bash
GEMINI_URL="$GEMINI_HOST/v1beta/models/gemini-embedding-001:embedContent"  # GEMINI_HOST 예: generativelanguage.googleapis.com
curl -s "$GEMINI_URL" \
  -H "Content-Type: application/json" \
  -H "x-goog-api-key: $GEMINI_API_KEY" \
  -d '{"taskType":"RETRIEVAL_DOCUMENT","content":{"parts":[{"text":"테스트 문서"}]},"output_dimensionality":768}'
```

### 8.6 인덱스 크기 계산

```python
def index_gb(dim, n, bytes_per=4):
    return dim * n * bytes_per / (1024**3)

for dim in (128, 256, 384, 768, 1024, 3072):
    print(dim, f"f32={index_gb(dim, 1_000_000):.2f}GB",
          f"f16={index_gb(dim, 1_000_000, 2):.2f}GB",
          f"int8={index_gb(dim, 1_000_000, 1):.2f}GB")
```

### 8.7 참조 벡터 대조

서버 벡터가 모델 카드의 벡터와 같은지 확인하려면, 같은 텍스트를 sentence-transformers로 인코딩한 참조 벡터와 코사인을 비교한다. 목표는 0.9999 이상이다. 잘못된 pooling은 0.42, LoRA 누락은 0.78 수준으로 떨어진다(S15).

```python
import numpy as np

def cosine(a, b):
    a, b = np.asarray(a), np.asarray(b)
    return float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b)))
```

### 8.8 C1 BAAI/bge-m3 재현 태그
- download_id (다운로드 ID): `BAAI/bge-m3` (Hugging Face 저장소)
- quantization (양자화): 이 절차는 별도 양자화를 지정하지 않는다(기본 정밀도). GGUF Q8_0 변형은 별도 파일로 측정한다.
- run_command (실행 명령): `MODEL=BAAI/bge-m3 N=100 BATCH=32 MAX_LEN=512 THREADS=8 python bench_embed.py`
- measurement (측정): `bench_embed.py`의 p50/p95 지연(ms)과 RSS(MB).

### 8.9 C2 intfloat/multilingual-e5-large-instruct 재현 태그
- download_id (다운로드 ID): `intfloat/multilingual-e5-large-instruct` (Hugging Face 저장소)
- quantization (양자화): 별도 양자화 없이 기본 정밀도로 측정한다. 512토큰 제한을 넘기지 않는다.
- run_command (실행 명령): `MODEL=intfloat/multilingual-e5-large-instruct N=100 BATCH=8 MAX_LEN=512 THREADS=8 python bench_embed.py`
- measurement (측정): `bench_embed.py`의 p50/p95 지연(ms)과 RSS(MB).

### 8.10 C3 intfloat/multilingual-e5-small 재현 태그
- download_id (다운로드 ID): `intfloat/multilingual-e5-small` (Hugging Face 저장소)
- quantization (양자화): TEI CPU 경로는 별도 양자화를 지정하지 않고, int8/ONNX 변형은 별도 측정으로 분리한다.
- run_command (실행 명령): 8.3절 TEI `curl` 명령 또는 `MODEL=intfloat/multilingual-e5-small N=400 BATCH=16 MAX_LEN=512 THREADS=8 python bench_embed.py`
- measurement (측정): 8.3절 TEI 처리량(texts/s)과 `bench_embed.py`의 p50/p95·RSS.

### 8.11 C4 Qwen/Qwen3-Embedding-0.6B 재현 태그
- download_id (다운로드 ID): `Qwen/Qwen3-Embedding-0.6B` (Hugging Face 저장소, GGUF 변환본 사용)
- quantization (양자화): Q8_0 GGUF로 측정한다. f16과 Q8_0 결과를 같은 표에서 섞지 않는다.
- run_command (실행 명령): 8.4절 `llama-server` + `curl` 명령
- measurement (측정): `bench_embed.py` 또는 llama.cpp 서버의 p50/p95 지연과 RSS.

### 8.12 C5 jinaai/jina-embeddings-v3 재현 태그
- download_id (다운로드 ID): `jinaai/jina-embeddings-v3` (Hugging Face 저장소, f16 GGUF + 태스크 LoRA)
- quantization (양자화): f16 GGUF를 쓰고 태스크 LoRA를 별도로 적용한다.
- run_command (실행 명령): 8.4절 Jina `llama-server` + LoRA 명령
- measurement (측정): `bench_embed.py`와 같은 텍스트로 p50/p95 지연과 RSS를 기록한다.

### 8.13 C6 embed-multilingual-v3.0 (Cohere) 재현 태그
- download_id (다운로드 ID): `embed-multilingual-v3.0` (Cohere 관리형 API, 로컬 다운로드 없음)
- quantization (양자화): 해당 없음(관리형 API).
- run_command (실행 명령): 8.5절 Cohere `curl` 명령
- measurement (측정): API 지연은 이번 조사에서 미측정이다(9절).

### 8.14 C7 text-embedding-3-large (OpenAI) 재현 태그
- download_id (다운로드 ID): `text-embedding-3-large` (OpenAI 관리형 API, 로컬 다운로드 없음)
- quantization (양자화): 해당 없음(관리형 API). `dimensions` 축소는 양자화가 아니다.
- run_command (실행 명령): 8.5절 OpenAI `curl` 명령
- measurement (측정): API 지연은 이번 조사에서 미측정이다(9절).

### 8.15 C8 gemini-embedding-001 (Google) 재현 태그
- download_id (다운로드 ID): `gemini-embedding-001` (Google 관리형 API, 로컬 다운로드 없음)
- quantization (양자화): 해당 없음(관리형 API). `output_dimensionality` 축소는 양자화가 아니다.
- run_command (실행 명령): 8.5절 Gemini `curl` 명령
- measurement (측정): API 지연은 이번 조사에서 미측정이다(9절).

### 8.16 C9 paraphrase-multilingual-mpnet-base-v2 재현 태그
- download_id (다운로드 ID): `sentence-transformers/paraphrase-multilingual-mpnet-base-v2` (Hugging Face 저장소)
- quantization (양자화): 별도 양자화 없이 기본 정밀도로 측정한다.
- run_command (실행 명령): `MODEL=sentence-transformers/paraphrase-multilingual-mpnet-base-v2 N=400 BATCH=16 MAX_LEN=128 THREADS=8 python bench_embed.py`
- measurement (측정): `bench_embed.py`의 p50/p95 지연(ms)과 RSS(MB).

## 9. 미검증

이번 조사에서 확인하지 못한 것들이다. 결정 전에 별도 검증이 필요하다.

1. **직접 벤치마크 없음.** 이 보고서의 CPU 수치는 모두 3자 측정 글에서 인용했다. 이 저장소의 하드웨어에서 같은 스크립트를 돌려 확인하지 않았다.
2. **한국어 품질 미측정.** MTEB Multilingual 평균과 BUCC 점수는 있지만, 한국어 위키/사내 문서 검색셋에서 후보별 재현율을 비교하지 않았다. C3의 한국어 단독 성능, C1의 한국어 장문 검색, C4의 한국어 instruction 효과는 미검증이다.
3. **C2의 CPU 지연 미측정.** 512토큰 제한 때문에 Arcanada 실험에서 사전 제외됐다(S14). 0.6B 모델의 실제 CPU 처리량은 별도 측정이 필요하다.
4. **C6/C7/C8의 네트워크 지연·rate limit 미측정.** API p50/p99, 동시성 한도, 재시도 비용을 확인하지 않았다. 가격은 C8의 $0.15/1M 토큰만 확인했다(S12).
5. **인덱스 실제 크기 미측정.** 4.2절은 순수 벡터 계산이다. HNSW/IVF/pgvector 인덱스의 실제 디스크 사용량과 빌드 시간은 측정하지 않았다.
6. **C7/C8의 언어별 품질 미확인.** C7은 언어 수를 공개하지 않고(S10), C8의 68.37은 001 자체 점수인지 확정할 수 없다(S5, S12).
7. **C4 4B/8B 미포함.** 이번 후보는 0.6B만 다뤘다. 4B/8B는 품질이 높지만 CPU 운영 비용이 크게 다르다(S5).
8. **C5의 라이선스 법률 검토 없음.** CC BY-NC 4.0은 모델 카드 표기이며, 상업적 사용 가능 여부는 별도 계약이 필요하다(S7, S8).
9. **C9의 현대적 품질 미검증.** 128토큰 제한 때문에 장문 RAG 비교에서 제외했다. 짧은 문장 유사도 용도로만 평가해야 한다(S13).
10. **프롬프트/접두어 효과의 정량 비교 없음.** C2의 instruction, C3의 `query:`/`passage:`, C4의 instruction을 같은 조건에서 on/off 비교하지 않았다.

## 10. 권장

권장은 3개다. 나머지는 조건부 후보다.

### 권장 1 — CPU 대량 색인, 짧은 청크: `multilingual-e5-small` (C3)

- 이유: 6 vCPU VM에서 292 texts/s, 1.93GiB. MIT 라이선스. 384차원이라 1M 벡터가 float32 1.5GB다(S15, S3, S4).
- 맞는 경우: 청크가 512토큰 이하이고, 하루 수백만 청크를 CPU로 색인하며, 품질보다 처리량과 비용이 우선일 때.
- 반대 조건: 512토큰을 넘는 문서, 복잡한 다국어 검색, 높은 재현율이 필요한 경우. 이때는 C1 또는 C4로 올린다.
- 필수 설정: `query:`/`passage:` 접두어, 512토큰 이하 청크(S15).

### 권장 2 — 온프레미스 기본값, 혼합 언어·장문: `BAAI/bge-m3` (C1)

- 이유: MIT, 1024차원, 8192토큰, 100+ 언어, dense/sparse/ColBERT를 한 모델에서 제공한다(S1). Ryzen 5 3600 CPU에서 118 ms/chunk, 914MB는 1GB 남짓 여유로 운영 가능한 수준이다(S14).
- 맞는 경우: 사내 문서, 다국어 위키, 법률/기술 문서처럼 청크가 길고 정확한 키워드 매칭도 필요한 경우.
- 반대 조건: 4코어 이하의 작은 CPU, 수천만 건 대량 색인, 100ms 이하 단건 지연이 필요한 경우. 이때는 C3 또는 관리형 API를 검토한다.
- 운영 팁: dense 단일 모드보다 BM25/sparse와 하이브리드로 묶고, 리랭커를 붙인다(S1). 긴 문맥을 항상 8192로 쓰지 말고 청크 상한을 정한다.

### 권장 3 — 32K 문맥·공개 라이선스·품질 균형: `Qwen3-Embedding-0.6B` (C4)

- 이유: Apache-2.0, 1024차원(32~1024 MRL), 32768토큰, 100+ 언어. MTEB Multilingual 표에서 0.6B가 64.33으로 C2(63.22)보다 약간 높다(S5, S6).
- 맞는 경우: 긴 문서를 잘게 자르기 싫고, 상업적 사용이 가능한 공개 모델이 필요하며, GPU 또는 16스레드급 CPU(측정값 438 tokens/s)를 쓸 수 있는 경우.
- 반대 조건: CPU 단건 지연이 중요한 경우. llama.cpp에서 비슷한 크기 모델보다 느리다는 보고가 있고(S17), instruction을 빼면 1~5% 품질이 떨어진다(S5).
- 필수 설정: 질의 instruction, left padding, last-token pooling, 2048토큰 이하로 시작(S5, S16).

### 조건부 후보

- **관리형 API, 데이터 반출 허용:** `gemini-embedding-001` (C8). 3072차원, 2048토큰, 100만 토큰당 $0.15(S12). 다만 68.37점이 001 자체 점수인지 확인해야 하고(S5, S12), 2048토큰 제한과 버전 변경에 따른 재색인을 감수해야 한다.
- **관리형 API, 100+ 언어·512토큰:** `embed-multilingual-v3.0` (C6). 1024차원, 100+ 언어(S9). v5(128K)와 혼동하지 않는다.
- **OpenAI 생태계 통합:** `text-embedding-3-large` (C7). 3072차원, 8192토큰, `dimensions` 축소(S10). 언어 수가 공개되지 않으므로 대상 언어 평가가 선행되어야 한다.
- **비상업 프로젝트·8K·89개 언어:** `jina-embeddings-v3` (C5). 품질은 좋지만 CC BY-NC 4.0이고 LoRA·pooling 검증이 필수다(S7, S15).
- **레거시 기준선:** `paraphrase-multilingual-mpnet-base-v2` (C9). 128토큰이라 신규 장문 RAG에는 권하지 않는다(S13).

### 선택 체크리스트

1. 청크가 512토큰을 넘는가? → C2, C3, C6, C9를 제외한다. C1, C4, C5, C7, C8만 남긴다.
2. 상업적 사용인가? → C5를 제외한다(S7).
3. 데이터를 외부로 보낼 수 없는가? → C6, C7, C8을 제외한다.
4. CPU 코어가 4개 이하인가? → C3를 우선하고, C4는 스레드가 충분할 때만 검토한다(S15, S16).
5. 정확한 키워드/숫자 검색이 중요한가? → C1의 sparse + dense 하이브리드를 우선한다(S1).
6. 100개 이상 언어를 한 모델로 덮어야 하는가? → C1, C4, C6을 우선하고, 한국어 평가셋으로 확인한다.
7. 벡터 저장 비용이 중요한가? → 384차원 C3, 또는 C4/C5/C7/C8의 MRL 축소를 검토한다. 축소 후 재평가는 필수다.

### 10.4 탈락 후보와 이유

- C2 `multilingual-e5-large-instruct`: 512토큰 제한과 0.6B CPU 비용 때문에 대량 색인 기본값에서 탈락했다(S2).
- C5 `jina-embeddings-v3`: CC BY-NC 4.0이라 상업용 기본값에서 탈락했다(S7).
- C6 `embed-multilingual-v3.0`: 512토큰이고 데이터 반출이 필요해 온프레미스 기본값에서 탈락했다(S9).
- C7 `text-embedding-3-large`: 언어 수가 비공개이고 데이터 반출이 필요해 기본값에서 탈락했다(S10).
- C8 `gemini-embedding-001`: 2048토큰·관리형이라 데이터 반출 불가 환경에서 탈락했다(S12).
- C9 `paraphrase-multilingual-mpnet-base-v2`: 128토큰이라 장문 RAG에서 탈락했다(S13).

### 10.5 신뢰도

- 전체 신뢰도: 중간. 근거는 모델 카드·공식 문서·3자 CPU 측정 글이다. 직접 벤치마크와 한국어 평가셋 재현이 없으므로(9절) 순위 확신은 중간을 넘지 않는다. C1과 C3의 선택은 측정 조건이 달라 동일 조건 비교가 아니다(S14, S15).

---

## 부록 A. 출처

모든 URL은 2026-12-02에 직접 열어 확인했다.

| ID | URL | 접근일 | 사용한 내용 |
|---|---|---|---|
| S1 | https://huggingface.co/BAAI/bge-m3 | 2026-12-02 | 1024차원, 8192토큰, 100+ 언어, MIT, dense/sparse/ColBERT, MLDR, BM25 비교 |
| S2 | https://huggingface.co/intfloat/multilingual-e5-large-instruct | 2026-12-02 | 1024차원, 512토큰, 100개 언어, MIT, instruction 필수, 저자원 언어 성능 저하 |
| S3 | https://huggingface.co/intfloat/multilingual-e5-small/raw/main/README.md | 2026-12-02 | MIT, 언어 태그, BUCC 점수(de-en 98.04, fr-en 93.35, ru-en 94.07, zh-en 89.26) |
| S4 | https://huggingface.co/intfloat/multilingual-e5-small/raw/main/config.json | 2026-12-02 | hidden_size 384, max_position_embeddings 512, 12층 |
| S5 | https://huggingface.co/Qwen/Qwen3-Embedding-0.6B | 2026-12-02 | 1024/32K/100+, Apache-2.0, MTEB Multilingual 표(0.6B 64.33, C1 59.56, C2 63.22, C6 61.12, C7 58.93, C8 68.37), instruction 1~5% |
| S6 | https://qwenlm.github.io/blog/qwen3-embedding/ | 2026-12-02 | Apache-2.0, 100+ 언어, 32K, 0.6B/4B/8B |
| S7 | https://huggingface.co/jinaai/jina-embeddings-v3/raw/main/README.md | 2026-12-02 | 라이선스 `cc-by-nc-4.0` (front matter) |
| S8 | https://jina.ai/news/jina-embeddings-v3-a-frontier-multilingual-embedding-model/ | 2026-12-02 | 570M/572M, 8192토큰, 89개 언어, 1024차원, MRL 32, CC BY-NC 4.0, e5-large-instruct 대비 다국어 우위 주장 |
| S9 | https://docs.cohere.com/docs/cohere-embed | 2026-12-02 | embed-multilingual-v3.0 1024차원/512토큰/100+ 언어, v5 128K/2048차원 |
| S10 | https://platform.openai.com/docs/guides/embeddings | 2026-12-02 | text-embedding-3-large 3072차원/8192입력, dimensions 파라미터, 수동 축소 시 L2 정규화 |
| S11 | https://ai.google.dev/gemini-api/docs/embeddings | 2026-12-02 | Gemini Embedding 2: 100+ 언어, MRL, 3072차원 기본, 001은 비3072 차원 수동 정규화 |
| S12 | https://ai.google.dev/gemini-api/docs/models/gemini-embedding-001 | 2026-12-02 | 001 텍스트 입력, 2048토큰, 128~3072차원, $0.15/1M 토큰 |
| S13 | https://huggingface.co/sentence-transformers/paraphrase-multilingual-mpnet-base-v2 | 2026-12-02 | 768차원, 128토큰, 50개 언어, Apache-2.0, 0.3B |
| S14 | https://arcanada.ai/en/blog/embedding-model-benchmark | 2026-12-02 | Ryzen 5 3600 CPU: bge-m3 118ms/chunk, 23.7 chunks/s, 914MB; e5-large 512토큰 제외 |
| S15 | https://www.bigiron.cc/guides/serving-embedding-models-ollama-does-not-have-llama-cpp-and-tei | 2026-12-02 | 6vCPU/14GB: e5-small 292 texts/s/1.93GiB, jina-v3 24~27 texts/s/1.1GB+LoRA, LoRA 누락 0.78, TEI OOM, llama.cpp HTTP 500 |
| S16 | https://imprintmcp.alexandruleca.com/adr/0086-embeddings-run-on-llama-cpp-without-cuda/ | 2026-12-02 | Qwen3-0.6B Q8 639MB, CPU 438 tokens/s(16스레드), ONNX int8 291 tokens/s, 프로세스당 0.6GB+compute buffer |
| S17 | https://github.com/ggml-org/llama.cpp/issues/19933 | 2026-12-02 | Qwen3-Embedding-0.6B 409토큰 6878 tokens/s vs 비교 모델 31383 tokens/s, 약 5배 느림 보고 |
| S18 | https://www.sbert.net/docs/pretrained_models.html | 2026-12-02 | paraphrase-multilingual-mpnet-base-v2: 50+ 언어, multilingual knowledge distillation 모델 목록 |
