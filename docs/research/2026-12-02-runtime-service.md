# 런타임·서비스 리서치 (2026-12-02)

## 요약

- **권장안은 Python 3.12 + ONNX Runtime CPU + SQLite WAL의 단일 프로세스·단일 추론 워커다.** HTTP 요청은 큐에 넣고, 모델 추론과 DB 쓰기는 한 워커가 직렬 처리한다. Bun은 서비스 호스트가 아니라 opencode 플러그인/런처 쪽에 둔다.
- **ONNX Runtime은 서비스 런타임이 아니라 추론 계층이다.** Python과 Bun 양쪽에서 쓸 수 있지만, Python 쪽이 `SessionOptions`·양자화 도구·sqlite3 표준 라이브러리 조합이 가장 성숙하다.
- 실측 환경은 **Python 3.12.10, SQLite 3.49.1, Bun 1.4.2, RAM 13.06GiB, 8코어/16논리 프로세서**다. `onnxruntime`은 아직 설치되어 있지 않아 이 문서의 CPU 지연·메모리는 대부분 **추정**이며, §8의 명령으로 측정해야 한다.
- 13.1GB 예산에서 **모델 가중치만 1.4~4.1GB**로 본다. ONNX Runtime arena·활성값·SQLite 캐시·Windows·opencode를 더하면 **7~10GB**가 현실적 범위이고, 두 모델을 FP32로 동시에 올리고 opencode 세션이 여러 개면 **12GB 근처까지 간다.** 임베딩 INT8, 단일 워커, arena 상한, 11.5GiB 소프트 상한이 필요하다.
- **SQLite 3.49.1은 WAL-reset 버그 수정판(3.51.3) 이전**이다. 단일 연결·단일 writer면 노출이 크게 줄지만, 가능하면 3.51.3 이상으로 올리거나 `pysqlite3-binary`/`apsw`로 번들 SQLite를 교체한다.
- **필수 안전장치**: 고정 loopback 포트 + `msvcrt.locking` 잠금 파일, 60초 lazy start, 유한 큐(8~16), 계층별 타임아웃, fail-closed, 충돌 시 기존 프로세스를 죽이지 않고 건강 상태를 확인한 뒤 재사용 또는 명확한 오류.

---

## 1. 후보 (런타임 비교)

이 절은 런타임 비교와 서비스 후보 비교를 함께 정리한다. 후보는 호스트 언어(Python/Bun)와 추론 계층(ONNX Runtime)을 분리해서 본다.

### 1.1 후보 정의

| # | 후보 | 서비스 호스트 | 추론 | DB | 패키징 | 한 줄 평가 |
|---|---|---|---|---|---|---|
| C1 | **Python 3.12 + uvicorn/HTTP + onnxruntime + sqlite3** | Python 프로세스 | ONNX Runtime Python | `sqlite3` 표준 | uv/venv | 모델·DB·양자화 도구가 한 언어에 모인다. 가장 검증하기 쉽다. (S5, S8, S10) |
| C2 | **Bun 1.4.x + `Bun.serve` + `bun:sqlite` + `onnxruntime-node`** | Bun 프로세스 | ONNX Runtime Node | `bun:sqlite` 내장 | `bun build --compile` 단일 exe | HTTP·SQLite·배포가 가볍다. 네이티브 애드온·Worker·API 격차가 변수다. (S17, S18, S19) |
| C3 | **Bun/Node 플러그인 + Python 서비스(HTTP)** | 하이브리드 | Python ONNX Runtime | Python SQLite | Python + Bun | opencode 플러그인은 Bun으로 두고, 무거운 모델·DB는 Python이 소유한다. (S5, S8, S18) |
| C4 | **C++/C# ONNX Runtime 네이티브 서비스** | 네이티브 | ONNX Runtime C/C++ | SQLite C | CMake/.NET | 성능·메모리 제어는 최고지만 빌드·배포·디버깅 비용이 이 PC 규모에 과하다. (S1, S3) |

ONNX Runtime 자체는 HTTP 서버가 아니다. C1~C3 모두 **추론 엔진으로 ONNX Runtime을 쓴다**는 점은 같다. 따라서 "Python vs Bun vs ONNX Runtime"은 세 동등 후보가 아니라 **호스트 언어 2개 + 공통 추론 계층 1개**로 읽는 것이 맞다.

### 1.2 비교 축

| 축 | C1 Python | C2 Bun | C3 하이브리드 | 판정 |
|---|---|---|---|---|
| ONNX Runtime API 성숙도 | Python API가 가장 넓다. `SessionOptions`, `RunOptions.terminate`, 양자화 도구가 모두 Python이다. | Node 바인딩은 CPU/DirectML/CUDA 프리빌트를 제공하지만 문서와 옵션 노출이 Python보다 좁다. | C1과 동일 | C1/C3 |
| SQLite | `sqlite3` 표준. `threadsafety=3`, `timeout`, `check_same_thread` 문서화. | `bun:sqlite` 내장. 동기 API, WAL·트랜잭션 지원. | C1과 동일 | 동등 |
| HTTP 서버 | uvicorn/FastAPI 또는 표준 `http.server`. 의존성 추가 필요. | `Bun.serve` 내장. `idleTimeout` 기본 10초, graceful `stop()`. | C1 + Bun 클라이언트 | C2가 가볍다 |
| 배포 | Python/uv/venv. 모델 파일 별도. | 단일 exe 가능. `.node` 애드온 임베드 문서 있음. | 둘 다 필요 | C2가 가볍다 |
| 네이티브 애드온 | ONNX Runtime wheel이 검증된 경로. | Node-API를 "from scratch"로 구현, "most" 확장 동작. ONNX Runtime Node 조합은 실측 필요. | C1이 안전 | C1 |
| 작업자/스레드 | GIL 때문에 Python 스레드는 CPU 병렬화에 한계. ORT 네이티브 추론은 별도. | Worker API는 **실험적**이라고 문서에 명시. | C1 | C1 |
| Windows 동작 | `msvcrt.locking`, `sqlite3`, `socket` 모두 표준. | `bun:sqlite`는 Windows에서 자체 SQLite 정적 링크, WAL sidecar 정리 동작이 macOS와 다르다. | C1 | C1 |
| 13.1GB 예산 | 모델 2개 + Python + SQLite를 한 프로세스에서 통제 가능. | 단일 exe + 내장 SQLite로 상주 메모리는 작을 수 있으나 ONNX Runtime 네이티브 메모리는 동일. | C1과 동일 | 동등 |

### 1.3 후보별 결정적 약점

- **C1**: HTTP 프레임워크 선택과 Python 프로세스 관리가 추가된다. `uvicorn --workers N`을 쓰면 SQLite writer와 모델이 N배가 되므로 **반드시 1 worker**여야 한다.
- **C2**: `Bun.serve`와 `bun:sqlite`는 매력적이지만, **Bun Worker가 실험적**이고 `onnxruntime-node`의 Windows CPU 프리빌트가 Bun의 Node-API 구현 위에서 동일하게 동작하는지 이 PC에서 확인하지 않았다. 또한 설치된 Bun은 1.4.2로, 이 저장소의 opencode fork가 요구하는 1.4.4보다 낮다.
- **C3**: 가장 보수적이다. opencode 플러그인은 이미 Bun이므로 클라이언트는 Bun으로 두고, 서비스만 Python으로 분리한다. 네트워크 hop이 하나 늘지만 loopback이라 비용이 작다.
- **C4**: 이 규모에서 빌드·크래시 덤프·Windows 배포 비용이 이득을 넘는다.

**1차 판정**: C1 또는 C3. v1은 **C3(플러그인=Bun, 서비스=Python)** 이 가장 안전하고, 서비스 내부는 C1 구조(단일 Python 프로세스)로 둔다. C2는 Bun 1.4.4+에서 네이티브 애드온·Worker·단일 exe를 모두 실측한 뒤 재검토한다.

---

## 2. 스펙

### 2.1 기능 요구

| ID | 요구 | 검증 방법 |
|---|---|---|
| F1 | 경험 조회: 상태/질문을 받아 후보 선택·점수·기권을 반환 | 고정 입력 20개로 응답 스키마 검사 |
| F2 | 경험 기록: 트리거·증거·도메인·action을 SQLite에 저장 | 저장 후 재조회, 중복 키 idempotency |
| F3 | 임베딩: 경험 문장을 벡터로 변환해 SQLite에 저장 | 동일 문장 2회 임베딩 코사인 1.0 |
| F4 | 헬스: 준비/로딩/실패 상태와 모델·큐·PID 노출 | `/health` 200/503 |
| F5 | 단일 인스턴스: 같은 사용자에서 2개 프로세스가 같은 DB를 쓰지 않음 | 동시 2회 기동, 두 번째는 거부 또는 기존 인스턴스 재사용 |
| F6 | fail-closed: 서비스·모델·DB 준비 실패 시 요청을 중단 | 모델 파일 이름 변경 후 503 확인 |

### 2.2 비기능 요구

| 항목 | 목표 | 근거/비고 |
|---|---|---|
| 기동 | 플러그인이 서비스 기동 후 **최대 60초** 대기 | 프로젝트 설계 문서의 lazy spawn 조건 |
| 추론 지연 | 결정 모델 1회 **600ms 이내** (설계 목표), 임베딩 별도 | Laya 카드의 CPU 193~464ms와 설계 600ms를 함께 본다. §3 참조 |
| 동시성 | HTTP 8 동시 요청, 추론 워커 1 | 큐 적체를 429/503으로 조기 거절 |
| 메모리 | 서비스 RSS 목표 ≤ 6GiB, 전체 13.06GiB 중 소프트 상한 10.5GiB, 하드 11.5~12.0GiB | §4 |
| DB | WAL, `synchronous=NORMAL`, `busy_timeout=5000`, 단일 writer | §6, §7 |
| 타임아웃 | 연결 1s, 요청 5s, 큐 대기 0.6s, 모델 로드 60s, 종료 10s | §2.5 |
| 보안 | `127.0.0.1`만 바인드, 본문 ≤ 256KB, 경로 파라미터 없음 | 로컬 단일 사용자 전제 |
| 관측 | JSON 로그 + 요청 ID + 큐 깊이 + RSS + DB busy 횟수 | 장애 분석 |

### 2.3 프로세스·스레드 모델

```
opencode (Bun)
   │  HTTP 127.0.0.1:8765
   ▼
Python service process
   ├─ HTTP acceptor threads (2~4)  ← 요청 파싱, 큐 put(timeout=0.6)
   ├─ bounded queue (maxsize=8~16)
   ├─ inference worker thread (1)  ← 모델 2개 소유, SQLite write 소유
   │    ├─ ONNX Runtime session A (embedding)
   │    ├─ ONNX Runtime session B (decision)
   │    └─ sqlite3.Connection (check_same_thread=True)
   └─ supervisor/watchdog (optional, same process or external)
```

핵심은 **모델과 DB를 한 스레드가 소유**하는 것이다. ONNX Runtime 세션은 여러 스레드에서 `Run()`이 가능하다고 문서에 나오지만, 그 사실을 이용해 동시에 호출하지 않는다. 동시 호출은 ORT intra-op 스레드와 큐 지연을 예측하기 어렵게 만들고, SQLite writer 직렬화와도 충돌한다.

### 2.4 API 계약(초안)

| 메서드/경로 | 요청 | 응답 | 실패 |
|---|---|---|---|
| `GET /health` | 없음 | `{status, pid, version, models:{...}, queue:{depth,capacity}, db:{wal,ok}}` | 503 `{status:"starting|degraded|failed"}` |
| `POST /v1/experience/query` | `{state, questions?, limit?}` | `{request_id, candidates[], decision:{choice|score|noul, abstain, confidence}, elapsed_ms}` | 400, 429(큐 만료), 503, 504 |
| `POST /v1/experience/learn` | `{trigger, evidence, domain, action, idempotency_key}` | 202 `{id, status}` | 409 중복, 422 검증 실패, 503 |
| `POST /v1/embed` | `{texts[]}` | `{vectors[][], dim, elapsed_ms}` | 400(길이 초과), 503 |
| `GET /metrics` | 없음 | Prometheus text | 404(비활성) |

모든 응답에 `request_id`와 `elapsed_ms`를 넣는다. 큐 대기와 추론 시간을 분리해 기록해야 600ms 예산이 실제로 어디서 깨지는지 알 수 있다.

### 2.5 큐·스레드 안전·타임아웃·싱글턴

- **큐**: `queue.Queue(maxsize=8)`(또는 16). HTTP 스레드는 `put(item, timeout=0.6)`; `queue.Full`이면 429와 `Retry-After: 1`. 워커는 `get(timeout=0.5)`로 깨어나 종료 플래그를 확인한다. `task_done()`을 반드시 호출한다. Python 문서는 `maxsize`가 0 이하이면 무한 큐라고 명시하므로, **0을 쓰지 않는다**.
- **Windows 주의**: `Queue.get(block=True, timeout=None)`은 Windows에서 인터럽트 불가능한 대기라고 문서에 적혀 있다. 항상 `timeout`을 준다.
- **스레드 안전**: Python `sqlite3`는 이 환경에서 `threadsafety=3`(serialized)이지만, 문서는 `check_same_thread=False`일 때 쓰기 직렬화를 사용자가 해야 할 수 있다고 말한다. 따라서 연결을 공유하지 않고 **워커 스레드가 단독 소유**한다. HTTP 스레드는 DB를 직접 만지지 않는다.
- **ONNX Runtime**: 한 세션을 한 워커가 순차 호출한다. `intra_op_num_threads`는 4~6으로 고정하고 `execution_mode=ORT_SEQUENTIAL`, `allow_spinning=0`을 검토한다. 기본값 0은 물리 코어 수만큼 스레드를 만들므로, 다른 세션/프로세스와 겹치면 과다 구독이 된다.
- **타임아웃 계층**:
  - 클라이언트 연결 1s, 읽기 5s.
  - 큐 대기 0.6s(결정) / 2s(임베딩 배치).
  - 추론 소프트 3s, 하드 10s.
  - 모델 로드 60s.
  - 종료 유예 10s.
- **싱글턴**:
  - 잠금 파일: `%LOCALAPPDATA%\experience-service\service.lock`.
  - Windows `msvcrt.locking(fd, LK_NBLCK, 1)`로 1바이트 비차단 잠금. 실패하면 다른 인스턴스가 있다는 뜻이다.
  - 잠금 파일은 프로세스 종료 시 OS가 잠금을 풀지만 파일은 남는다. **파일 존재만으로 중복이라고 판단하지 않는다.**
  - 포트: `127.0.0.1:8765` 고정. 바인드 실패 시 `GET /health`를 500ms로 호출해 동일 버전 인스턴스인지 확인한다. 건강하면 재사용, 아니면 명확한 오류로 중단한다. **다른 프로세스를 포트로 찾아 죽이지 않는다.**
  - `SO_REUSEADDR`을 무조건 설정하지 않는다. Windows에서는 두 소켓이 같은 포트에 붙는 동작을 만들 수 있어 싱글턴 보장이 깨진다.

---

## 3. CPU 지연

### 3.1 측정 환경과 표기

- 실측: Python 3.12.10, SQLite 3.49.1, Bun 1.4.2, RAM 13.06GiB, AMD Ryzen 7 7735HS(8코어/16논리).
- `onnxruntime` 미설치. 따라서 아래 값은 **벤더 공개값 또는 계산 추정**이며, 이 PC의 측정값이 아니다.
- 표기: `[인용]` = 공개 문서/카드 값, `[추정]` = 파라미터·FLOPs 기반 범위, `[미검증]` = 이번 조사에서 확인하지 못함.

### 3.2 모델별 지연

| 모델 | 입력 | 런타임 | 지연 | 상태 |
|---|---|---|---|---|
| Laya English (421M) | 512 토큰, 1 질문 | CPU | **193~464ms** | `[인용]` Laya 카드의 `Router(preload=True)` CPU 값 |
| Laya multilingual (322M) | 1,024 토큰 | CPU | 150~350ms | `[추정]` 카드의 "2.2x faster"와 English CPU 값을 결합한 범위. 실측 아님 |
| KURE-v1 (0.6B) | 128 토큰 | CPU FP32 | 150~500ms | `[추정]` 2×0.6B×128 FLOPs와 8코어 유효 처리량 범위 |
| KURE-v1 (0.6B) | 256 토큰 | CPU FP32 | 300~1,000ms | `[추정]` |
| KURE-v1 (0.6B) | 512 토큰 | CPU FP32 | 600~2,000ms | `[추정]` |
| KURE-v1 (0.6B) | 256 토큰 | CPU INT8 | 200~700ms | `[추정]` VNNI/AVX-512 유무에 따라 달라짐. 미검증 |
| 결정 + 임베딩 합계 | 1 요청 | CPU | **0.6~2.0s** | `[추정]` 단일 워커 기준. p95는 측정 필요 |

### 3.3 해석

- Laya 카드의 193~464ms는 **결정 모델 1회**다. 설계의 600ms 예산은 이 범위 안에 들어오지만, 여유가 136~407ms뿐이다. JSON 파싱·큐 대기·SQLite 조회를 더하면 600ms를 넘길 수 있다.
- 임베딩 0.6B를 같은 요청에서 함께 돌리면 **0.6~2.0초**가 현실적이다. "결정 600ms"와 "임베딩 포함 600ms"를 같은 예산으로 보면 안 된다.
- 단일 워커에서 동시 8요청이 오면 마지막 요청은 **4~16초**를 기다린다. 큐 대기 0.6s에서 거절하지 않으면 클라이언트 타임아웃이 먼저 터진다. 429를 정상 동작으로 설계해야 한다.
- INT8이 항상 빠른 것은 아니다. 이 CPU의 VNNI/AVX-512 지원 여부를 확인하지 않았고, ONNX Runtime 문서도 구형 하드웨어에서는 양자화 이득이 없거나 느려질 수 있다고 명시한다.

---

## 4. 메모리

### 4.1 실제 예산

- `Win32_ComputerSystem.TotalPhysicalMemory` = **13.06GiB** (프로젝트 표기 13.1GB, 이하 **13GB 예산**).
- Windows·opencode·IDE·브라우저가 같은 PC에서 동작한다. 서비스가 13.1GiB를 모두 쓸 수 있다고 가정하면 안 된다.

### 4.2 모델 가중치

| 모델 | 파라미터 | FP32 | INT8 | 카드/파일 기준 | 비고 |
|---|---:|---:|---:|---:|---|
| Laya English | 421M | 1.68GB | 0.42GB | **~0.81GB** | 카드의 `laya.load` 설명. F16/F32 혼합 가능 |
| Laya multilingual | 322M | 1.29GB | 0.32GB | **~0.65GB** | 카드 설명 |
| KURE-v1 | 0.6B | 2.40GB | 0.60GB | 모델 크기 0.6B | 1024차원, 8192 컨텍스트 |
| bge-m3 | 0.6B급 | ~2.3GB | ~0.57GB | 1024차원, 8192 | KURE의 베이스 |

주의: Laya 카드의 0.81GB/0.65GB는 **F16 계열 파일 크기**로 보인다. ONNX Runtime CPU EP는 float16 연산을 지원하지 않는다고 문서에 명시되어 있으므로, CPU에서는 FP32/INT8로 내보내거나 float32 연산으로 구성된 그래프를 써야 한다. 따라서 **카드 파일 크기보다 CPU 상주 메모리가 커질 수 있다.**

### 4.3 시나리오별 합계

| 시나리오 | 가중치 | ORT/Python/활성값 | SQLite | Windows+opencode | 합계(추정) | 판정 |
|---|---:|---:|---:|---:|---:|---|
| English Laya + KURE INT8, 단일 세션 | 1.4GB | 0.8~1.5GB | 0.3~0.8GB | 3~5GB | **5.5~8.7GB** | 여유 4GB+ |
| English Laya + KURE FP32, 단일 세션 | 3.2GB | 0.8~1.5GB | 0.3~0.8GB | 3~5GB | **7.3~10.5GB** | 여유 2.5~5.7GB |
| English+Multilingual Laya + KURE FP32 | 4.1GB | 1.0~1.8GB | 0.3~0.8GB | 4~6GB | **9.4~12.7GB** | 빠듯함 |
| 위 + opencode 2세션/브라우저 | 4.1GB | 1.0~1.8GB | 0.3~0.8GB | 6~8GB | **11.4~14.7GB** | 예산 초과 가능 |

### 4.4 권장 메모리 정책

- **상주 모델은 2개로 제한**: 임베딩 1개 + 결정 체크포인트 1개. English/Multilingual을 둘 다 상주시키지 않는다. 언어 전환이 필요하면 `max_loaded=1`로 재로드 비용(카드 기준 CPU 7.4초)을 감수하거나, 한국어 서비스면 multilingual만 쓴다.
- **임베딩은 INT8 우선 검토**. 정확도 손실이 허용 범위면 0.6GB로 줄어 13.1GiB에서 가장 큰 여유를 만든다. 정확도가 문제면 FP32 2.4GB를 쓰되 결정 모델은 INT8/FP32 중 측정으로 고른다.
- **ORT arena 상한**: `enable_cpu_mem_arena=True`는 기본이지만, 장시간 실행에서 arena가 커진 뒤 OS에 반환하지 않을 수 있다. `enable_cpu_mem_arena=False` 또는 주기적 재시작을 검토한다. 다만 끄면 할당 오버헤드가 늘 수 있으므로 측정 후 결정한다.
- **소프트/하드 상한**: 전체 사용량 10.5GiB에서 경고, 11.5GiB에서 신규 요청 503, 12.0GiB에서 supervisor가 서비스 재시작. 서비스 단독 RSS는 6GiB를 목표로 한다.
- **측정 지표**: Windows Working Set만 보지 말고 Private Bytes와 Paged/Nonpaged Pool도 본다. `Get-Process`의 `WorkingSet64`는 OS가 trim할 수 있어 실제 압박을 숨긴다.

---

## 5. 언어 근거

### 5.1 Python 근거

- **SQLite가 표준 라이브러리**다. `sqlite3.connect(timeout=5.0, check_same_thread=True)`가 기본이고, `threadsafety`는 SQLite 스레딩 모드에 따라 동적으로 설정된다. 이 PC에서 `threadsafety=3`을 실측했다. 별도 드라이버 없이 WAL·트랜잭션·FTS5를 쓸 수 있다.
- **ONNX Runtime Python API가 가장 넓다.** `SessionOptions`에 `enable_cpu_mem_arena`, `intra_op_num_threads`, `execution_mode`가 있고, `RunOptions.terminate`로 실행 중단 요청을 걸 수 있다. 양자화 도구(`quantize_dynamic`, `quantize_static`, `MatMul4BitsQuantizer`)도 Python 모듈이다.
- **Windows 표준 API 접근**: `msvcrt.locking`으로 비차단 파일 잠금을 만들 수 있고, `socket`으로 loopback HTTP를 띄울 수 있다. 추가 네이티브 의존성이 없다.
- **GIL**: CPython은 한 번에 한 스레드만 Python 바이트코드를 실행한다. 따라서 Python 스레드로 모델 2개를 병렬 추론하는 설계는 피해야 한다. 반대로 "단일 워커 + ORT 네이티브 추론"은 GIL 영향을 거의 받지 않는 구조다.
- **약점**: HTTP 프레임워크/의존성 관리(uv), 배포 크기, 시작 시간. `uvicorn --workers N`을 잘못 쓰면 모델·DB가 N배가 된다.

### 5.2 Bun 근거

- **`Bun.serve`가 내장 HTTP 서버**다. `idleTimeout` 기본 10초, 최대 255초, 0이면 비활성. `server.stop()`은 in-flight 요청을 기다리는 graceful shutdown을 제공한다. 로컬 서비스에 충분한 기능이다.
- **`bun:sqlite`가 내장**이다. 동기 API, prepared statement, 트랜잭션, WAL을 지원한다. 문서는 WAL을 "most applications"에 권장하고, Windows/Linux에서는 자체 SQLite 정적 링크로 close 후 sidecar를 제거하는 편이라고 설명한다.
- **단일 exe**: `bun build --compile --target=bun-windows-x64`로 Windows 실행 파일을 만들 수 있고, `.node` 애드온 임베드도 문서화되어 있다. 배포가 가장 가볍다.
- **Node-API**: Bun이 Node-API를 자체 구현했고 "most existing Node-API extensions work out of the box"라고 한다. `onnxruntime-node`의 Windows x64 CPU 프리빌트가 후보가 될 수 있다.
- **약점**: `Worker` API가 **실험적**이라고 문서 첫머리에 경고한다. `onnxruntime-node` + Bun + 단일 exe 조합은 이 PC에서 검증되지 않았다. 또한 설치된 Bun 1.4.2는 이 저장소의 opencode fork 요구(1.4.4)보다 낮다.

### 5.3 언어 선택

| 질문 | Python | Bun | 결론 |
|---|---|---|---|
| 모델 2개를 한 프로세스에서 소유하기 쉬운가 | 예 | 예 | 동등 |
| SQLite WAL·트랜잭션을 안정적으로 쓰는가 | 표준 라이브러리, 문서 풍부 | 내장, 문서 충분 | Python 우세(성숙도) |
| HTTP 서버를 의존성 없이 띄우는가 | 표준 `http.server`는 프로덕션에 부적합 | `Bun.serve` 내장 | Bun 우세 |
| 네이티브 ONNX Runtime을 검증된 경로로 쓰는가 | 휠/API 성숙 | Node-API "most", 실측 필요 | Python 우세 |
| 단일 파일 배포가 중요한가 | 아님 | `--compile` | Bun 우세 |
| 13.1GB에서 메모리 통제가 쉬운가 | 프로세스 1개, 도구 풍부 | 프로세스 1개, 도구 동등 | 동등 |

**결론**: v1은 Python. Bun은 opencode 플러그인/런처와, 나중에 서비스 호스트를 바꿀 때의 후보로 남긴다. Bun을 쓰려면 1.4.4+에서 `onnxruntime-node`·`bun:sqlite`·`Bun.serve`·단일 exe를 모두 같은 Windows PC에서 통과시킨 뒤 결정한다.

---

## 6. 실패 모드

| # | 실패 | 증상 | 원인 | 감지 | 대응 |
|---|---|---|---|---|---|
| 1 | 포트 충돌 | `OSError [WinError 10048]` | 다른 앱/이전 인스턴스가 8765 점유 | bind 예외, `Get-NetTCPConnection` | `/health` 500ms 확인. 동일 인스턴스면 재사용, 아니면 명확한 오류로 중단. 다른 프로세스 kill 금지 |
| 2 | 이중 인스턴스 | 두 프로세스가 같은 DB에 write | 잠금 없음/잠금 파일 존재만 확인 | `msvcrt.locking` 실패 | 비차단 잠금, 실패 시 health 확인. 잠금 파일 삭제 금지 |
| 3 | DB 잠김 | `sqlite3.OperationalError: database is locked` | 다른 연결이 긴 write/read 트랜잭션 보유 | busy timeout 초과 | WAL, `busy_timeout=5000`, `BEGIN IMMEDIATE`, 트랜잭션 짧게, 3회 지수 백오프 |
| 4 | WAL 무한 성장 | `-wal` 파일 수MB 이상 지속 | checkpoint starvation, 긴 reader, 자동 checkpoint 비활성 | `-wal` 크기, `PRAGMA wal_checkpoint` 결과 | 유휴 시 passive checkpoint, reader 커서 즉시 닫기, `wal_autocheckpoint` 유지 |
| 5 | WAL-reset 버그 | rare corruption | SQLite 3.49.1은 3.51.3 이전. 두 연결이 동시에 write/checkpoint할 때 | `PRAGMA integrity_check` | 3.51.3+로 업그레이드. 불가하면 단일 연결·단일 writer, 백업 |
| 6 | 모델 로드 OOM | 프로세스 종료/`MemoryError` | 두 모델 FP32 + arena + opencode | 이벤트 로그, RSS | INT8, 단일 모델 상주, arena 상한, 60s 로드 타임아웃 |
| 7 | 모델 로드 지연 | `/health`가 60s 넘게 `starting` | 콜드 디스크, AV 스캔, 큰 ONNX | 로드 시간 로그 | 60s 후 fail-closed, 재시도 1회, 모델 파일 SHA256 검증 |
| 8 | 큐 포화 | 429 급증, p95 폭증 | 단일 워커 대비 유입 과다 | `queue.depth`, 429 카운터 | maxsize 8~16, `put(timeout=0.6)`, 429+Retry-After, 배치/캐시 |
| 9 | 요청 타임아웃 | 클라이언트 504, 워커는 계속 실행 | ORT 호출이 느리거나 멈춤 | 요청별 elapsed, heartbeat | 소프트 3s/하드 10s, `RunOptions.terminate` 시도, 30s 초과 시 프로세스 재시작 |
| 10 | 크래시 중 write | 재기동 후 DB 복구 지연 | WAL/hot journal | 시작 시 `quick_check`, `-wal` 존재 | WAL이 자동 복구. `-wal`/`-shm`을 DB와 함께 보존. 복구 중 `SQLITE_BUSY` 재시도 |
| 11 | Windows AV/파일 잠금 | 모델/DB rename·삭제 실패 | Defender/백신 스캔 | `OSError`, 파일 잠금 | 데이터 디렉터리 제외, rename 대신 새 파일+백업, 재시도 |
| 12 | FP16 모델 로드 실패 | ORT 오류/성능 저하 | CPU EP는 float16 연산 미지원 | 세션 생성 오류 | FP32/INT8로 내보내기. FP16은 CPU에서 쓰지 않음 |
| 13 | Bun Worker/네이티브 애드온 실패 | 워커 종료, `dlopen` 오류 | Worker 실험적, Node-API 격차 | 기동 스모크 | Python 서비스로 폴백. Bun은 1.4.4+에서 재검증 |
| 14 | 버전 불일치 | 클라이언트/서비스 스키마 불일치 | 플러그인과 서비스 버전 독립 배포 | `/health.version`, 요청 스키마 | major/minor 계약, 하위 호환 1버전, 기동 시 버전 확인 |

---

## 7. 반대 증거

이 절은 "왜 위 권장이 틀릴 수 있는가"를 정리한다.

1. **ONNX Runtime의 `Run()` 스레드 안전은 만능이 아니다.** 공식 아키텍처 문서는 "Multiple threads can invoke Run() on the same inference session"라고 말하고, 커널 `Compute()`가 const라서 상태가 없다고 설명한다. 이번 구성은 CPU EP만 쓰고 한 워커가 순차 호출하므로 이 문장을 근거로 여러 워커를 두지 않는다. "thread-safe니까 동시에 호출해도 된다"는 결론은 메모리·SQLite writer·EP별 차이를 무시한 과도한 일반화다.
2. **양자화는 손실 변환이다.** ONNX Runtime 문서는 "Quantization is not a loss-less transformation"이라고 명시한다. Dynamic quantization은 활성값 scale/zero-point를 매 forward 계산하므로 정확도는 높지만 추론 비용이 추가된다. INT8이 항상 빠르지도 않다. VNNI/AVX-512가 없는 CPU에서는 이득이 작거나 음수일 수 있고, `S8S8` + QOperator는 x86-64에서 느리다고 문서가 경고한다.
3. **FP16은 CPU에서 답이 아니다.** ONNX Runtime 문서는 "the CPU version of ONNX Runtime doesn't support float16 ops"라고 명시한다. Laya 카드의 0.81GB/0.65GB 파일 크기는 F16 계열로 보이지만, CPU 서비스에서는 FP32/INT8로 내보내거나 float32 연산 그래프를 써야 하므로 메모리 이점을 그대로 얻지 못한다.
4. **Bun의 SQLite 3~6배 주장은 이 PC의 값이 아니다.** Bun 문서의 벤치마크는 M1 MacBook Pro, macOS 12.3.1에서 측정된 것이다. Windows의 파일 시스템·백신·SQLite 빌드가 다르므로 그대로 적용할 수 없다. `bun:sqlite`의 WAL sidecar 정리도 macOS에서는 Apple SQLite의 persistent WAL 때문에 다르게 동작한다고 문서가 설명한다.
5. **Bun Worker는 실험적이다.** 문서 첫머리에 "The Worker API is still experimental (particularly for terminating workers)"라고 적혀 있다. 서비스의 핵심 스레드 모델을 여기에 의존하는 것은 v1에서 리스크가 크다.
6. **Bun의 Node-API 호환은 "most"이지 "all"이 아니다.** `onnxruntime-node`가 Windows x64 CPU 프리빌트를 제공한다는 것은 확인했지만, Bun의 Node-API 구현 위에서 ONNX Runtime의 네이티브 라이브러리 로딩·스레드·에러 처리가 동일하게 동작하는지는 이 PC에서 검증되지 않았다. 단일 exe에 `.node`를 임베드하는 문서도 있지만, ONNX Runtime이 함께 쓰는 DLL이 있으면 별도 검증이 필요하다.
7. **SQLite 3.49.1은 WAL-reset 버그 수정 전이다.** SQLite 문서는 3.7.0~3.51.2에 버그가 있을 수 있고 3.51.3에서 수정되었다고 밝힌다. 발생 조건은 두 개 이상의 연결이 다른 스레드/프로세스에서 동시에 write/checkpoint하는 것이다. 단일 연결·단일 writer면 조건을 크게 줄일 수 있지만, read-only 연결을 따로 두면 다시 두 연결이 된다. "WAL이니까 안전하다"는 주장은 이 버전에서 100% 참이 아니다.
8. **Windows 포트 보호는 bind만으로 부족하다.** Python `socket` 문서는 플랫폼 의존 동작이 있다고만 말한다. Windows에서는 `SO_REUSEADDR` 조합에 따라 같은 포트에 둘 이상이 붙을 수 있으므로, 포트 바인드 성공을 싱글턴 증거로 쓰면 안 된다. 잠금 파일이 필요하다.
9. **GIL은 "ORM/JSON이 가볍다"는 가정에 의존한다.** 단일 워커 구조에서는 추론이 병목이라 GIL이 문제되지 않는다. 그러나 요청 본문이 크거나 JSON 변환·정규화를 Python에서 많이 하면 HTTP 스레드끼리 GIL을 다툰다. 본문 256KB 제한과 최소 파싱을 지켜야 한다.
10. **메모리 추정은 낙관적일 수 있다.** ONNX Runtime arena는 peak 이후 메모리를 붙잡을 수 있고, Windows Working Set은 trim되어 실제 압박을 숨긴다. Laya 카드의 파일 크기는 CPU FP32 상주 크기와 다르다. §4의 합계는 **측정 전 추정**이며, 24시간 soak 없이 13.1GB에 들어간다고 단정하면 안 된다.

---

## 8. 재현 명령

모든 명령은 PowerShell 5.1 기준이다. 자동화에서는 각 명령에 timeout을 두고, 서버는 foreground로 오래 붙잡지 않는다.

### 8.1 환경 확인

```powershell
python -c "import sys, sqlite3; print('python', sys.version.split()[0]); print('sqlite', sqlite3.sqlite_version); print('threadsafety', sqlite3.threadsafety)"
bun --version
uv --version
python -c "import importlib.util; print('onnxruntime', bool(importlib.util.find_spec('onnxruntime'))); print('numpy', bool(importlib.util.find_spec('numpy')))"
Get-CimInstance Win32_ComputerSystem | Select-Object @{n='RAM_GiB';e={[math]::Round($_.TotalPhysicalMemory/1GB,2)}}
Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors
```

### 8.2 ONNX Runtime CPU 지연 측정

`onnxruntime`은 별도 환경에 설치한다. 모델 경로는 실제 ONNX 파일로 바꾼다.

```powershell
$env:MODEL_ONNX = "C:\path\to\model.onnx"
$env:INPUT_NAME = "input_ids"
@'
import os, time, statistics
import numpy as np
import onnxruntime as ort

so = ort.SessionOptions()
so.intra_op_num_threads = 6
so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
so.add_session_config_entry("session.intra_op.allow_spinning", "0")
so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
sess = ort.InferenceSession(os.environ["MODEL_ONNX"], sess_options=so, providers=["CPUExecutionProvider"])
name = os.environ["INPUT_NAME"]
shape = sess.get_inputs()[0].shape
# 실제 모델에 맞게 입력을 만든다. 아래는 예시다.
x = np.ones([1, 256], dtype=np.int64)
for _ in range(5):
    sess.run(None, {name: x})
ts = []
for _ in range(50):
    t0 = time.perf_counter()
    sess.run(None, {name: x})
    ts.append((time.perf_counter() - t0) * 1000)
print("p50_ms", round(statistics.median(ts), 1))
print("p95_ms", round(sorted(ts)[int(len(ts)*0.95)-1], 1))
print("min_ms", round(min(ts), 1), "max_ms", round(max(ts), 1))
'@ | uv run --with onnxruntime --with numpy python -
```

### 8.3 서비스 RSS 측정

```powershell
$p = Start-Process -FilePath python -ArgumentList "service.py" -PassThru
Start-Sleep -Seconds 3
Get-Process -Id $p.Id | Select-Object Id,WorkingSet64,PrivateMemorySize64,Handles,CPU
# 30초마다 10회 샘플
1..10 | ForEach-Object {
  Start-Sleep -Seconds 30
  Get-Process -Id $p.Id | Select-Object Id,WorkingSet64,PrivateMemorySize64
}
Stop-Process -Id $p.Id
```

Python 내부에서 측정하려면:

```powershell
@'
import os, psutil
p = psutil.Process(os.getpid())
print("rss_mb", p.memory_info().rss // (1024*1024))
print("private_mb", p.memory_info().private // (1024*1024))
'@ | uv run --with psutil python -
```

### 8.4 큐 포화·타임아웃

```powershell
@'
import queue, threading, time

q = queue.Queue(maxsize=8)
def worker():
    while True:
        try:
            item = q.get(timeout=0.5)
        except queue.Empty:
            continue
        if item is None:
            q.task_done(); break
        time.sleep(0.2)  # 추론 대체
        q.task_done()

t = threading.Thread(target=worker, daemon=False)
t.start()
ok = full = 0
for i in range(20):
    try:
        q.put(i, timeout=0.6); ok += 1
    except queue.Full:
        full += 1
print("accepted", ok, "rejected", full, "qsize", q.qsize())
q.put(None); t.join()
'@ | python -
```

### 8.5 포트·잠금 파일

```powershell
Get-NetTCPConnection -LocalPort 8765 -ErrorAction SilentlyContinue |
  Select-Object LocalAddress,LocalPort,State,OwningProcess
```

```powershell
@'
import msvcrt, os, pathlib, time
p = pathlib.Path(os.environ["LOCALAPPDATA"]) / "experience-service" / "service.lock"
p.parent.mkdir(parents=True, exist_ok=True)
f = open(p, "a+b")
try:
    f.seek(0)
    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
    print("lock acquired; holding 60s")
    time.sleep(60)
except OSError as e:
    print("lock busy:", e)
finally:
    try:
        f.seek(0); msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
    except OSError:
        pass
    f.close()
'@ | python -
```

### 8.6 SQLite WAL·busy·복구

```powershell
$env:DB = "$env:TEMP\experience-test.db"
@'
import os, sqlite3, time
db = os.environ["DB"]
c = sqlite3.connect(db, timeout=5.0)
c.execute("PRAGMA journal_mode=WAL")
c.execute("PRAGMA synchronous=NORMAL")
c.execute("PRAGMA busy_timeout=5000")
c.execute("CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, v TEXT)")
c.execute("DELETE FROM t")
c.commit()
print("journal_mode", c.execute("PRAGMA journal_mode").fetchone()[0])
print("integrity", c.execute("PRAGMA integrity_check").fetchone()[0])
c.close()
'@ | python -
```

두 연결 경합:

```powershell
$env:DB = "$env:TEMP\experience-test.db"
@'
import os, sqlite3, time, threading
db = os.environ["DB"]
a = sqlite3.connect(db, timeout=5.0, isolation_level=None)
b = sqlite3.connect(db, timeout=0.2, isolation_level=None)
a.execute("PRAGMA journal_mode=WAL")
a.execute("BEGIN IMMEDIATE")
a.execute("INSERT INTO t(v) VALUES('a')")
try:
    b.execute("BEGIN IMMEDIATE")
    b.execute("INSERT INTO t(v) VALUES('b')")
    b.commit()
    print("second writer unexpectedly succeeded")
except sqlite3.OperationalError as e:
    print("second writer blocked:", e)
finally:
    a.rollback(); a.close(); b.close()
'@ | python -
```

크래시 복구(테스트 전용):

```powershell
$env:DB = "$env:TEMP\experience-test.db"
# write 후 프로세스를 강제 종료하는 테스트는 별도 스크립트에서 수행한다.
python -c "import sqlite3,os; c=sqlite3.connect(os.environ['DB']); print(c.execute('PRAGMA integrity_check').fetchone()[0]); print(c.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()); c.close()"
Get-ChildItem "$env:TEMP\experience-test.db*" | Select-Object Name,Length
```

### 8.7 Bun 비교

```powershell
bun --version
bun -e "import {Database} from 'bun:sqlite'; const db=new Database(':memory:'); console.log(db.query('select sqlite_version() as v').get())"
bun -e "const s=Bun.serve({port:0,fetch(){return new Response('ok')}}); console.log(s.url.href); setTimeout(()=>s.stop(),100)"
```

`onnxruntime-node`는 별도 임시 디렉터리에서만 시험한다.

```powershell
$tmp = Join-Path $env:TEMP "bun-ort-test"
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
Push-Location $tmp
bun init -y | Out-Null
bun add onnxruntime-node
@'
import * as ort from "onnxruntime-node";
console.log("onnxruntime-node loaded", typeof ort.InferenceSession);
'@ | Set-Content -Encoding UTF8 test.mjs
bun test.mjs
Pop-Location
```

단일 exe는 모델 파일을 포함하지 않는 스모크부터:

```powershell
bun build --compile --target=bun-windows-x64 .\service.ts --outfile .\service.exe
.\service.exe
```

### 8.8 8 동시 요청 스트레스

```powershell
@'
import concurrent.futures, json, time, urllib.request

HOST = "127.0.0.1"
PORT = 8765
URL = "http://" + HOST + ":" + str(PORT) + "/v1/experience/query"
body = json.dumps({"state": "test", "questions": {}}).encode()
def one(i):
    req = urllib.request.Request(URL, data=body, headers={"Content-Type": "application/json"})
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, (time.perf_counter()-t0)*1000
    except Exception as e:
        return type(e).__name__, (time.perf_counter()-t0)*1000

with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
    out = list(ex.map(one, range(100)))
print("status_counts", {k: sum(1 for s,_ in out if s==k) for k in set(s for s,_ in out)})
lat = sorted(ms for _,ms in out)
print("p50_ms", round(lat[len(lat)//2],1), "p95_ms", round(lat[int(len(lat)*0.95)-1],1))
'@ | python -
```

### 8.9 C1 — Python 3.12 + uvicorn + onnxruntime + sqlite3
- 다운로드 ID: `python==3.12`(uv), `onnxruntime`, 모델 `nlpai-lab/KURE-v1`(S23)
- 양자화 변형: 임베딩 INT8(`onnx/model_int8.onnx`) 우선, FP32 대조
- 실행 명령:
```powershell
uv venv .venv; .\.venv\Scripts\Activate.ps1
uv pip install "onnxruntime>=1.20" numpy fastapi uvicorn
python service.py --host 127.0.0.1 --port 8765
```
- 측정 스크립트: §8.2 지연, §8.3 RSS (p50/p95, WorkingSet/Private)

### 8.10 C2 — Bun 1.4.x + Bun.serve + bun:sqlite + onnxruntime-node
- 다운로드 ID: `bun@1.4.4`(또는 이상), `onnxruntime-node`, 모델 `convaiinnovations/laya`(S22)
- 양자화 변형: ONNX FP32/INT8 (`model_int8.onnx`)
- 실행 명령:
```powershell
powershell -NoProfile -Command "bun add onnxruntime-node; bun run service.ts"
```
- 측정 스크립트: §8.7 스모크 + §8.3 RSS

### 8.11 C3 — Bun/Node 플러그인 + Python 서비스 (HTTP)
- 다운로드 ID: `python==3.12` + `onnxruntime`, 클라이언트는 opencode 플러그인(Bun)
- 양자화 변형: 임베딩 INT8 + 결정 FP32/INT8
- 실행 명령:
```powershell
uv pip install onnxruntime fastapi uvicorn
python service.py --host 127.0.0.1 --port 8765
```
- 측정 스크립트: §8.8 8 동시 요청 + §8.3 RSS

### 8.12 C4 — C++/C# ONNX Runtime 네이티브 서비스
- 다운로드 ID: `onnxruntime` C/C++ 패키지, `Microsoft.ML.OnnxRuntime` NuGet
- 양자화 변형: FP32/INT8
- 실행 명령:
```powershell
powershell -NoProfile -Command "cmake --build build --config Release"
```
- 측정 스크립트: §8.2 등가 C++ 벤치마크 + §8.3 RSS

---

## 9. 미검증

| # | 미검증 항목 | 왜 중요한가 | 확인 방법 |
|---|---|---|---|
| 1 | 이 PC에서 ONNX Runtime CPU p50/p95 | §3은 벤더값/추정이다. 600ms 예산의 성립 여부가 달라진다 | §8.2를 실제 모델로 실행 |
| 2 | 두 모델 동시 상주 RSS | §4 합계는 추정. 13.1GiB 초과 여부를 결정 | §8.3을 모델 2개 로드 후 30분 측정 |
| 3 | Laya ONNX export의 실제 연산·FP16/INT8 지원 | 카드 파일은 F16 계열로 보이나 CPU EP는 FP16 미지원 | `onnx.checker`, `session.get_inputs()`, 세션 생성 로그 |
| 4 | Ryzen 7 7735HS의 VNNI/AVX-512 지원 | INT8 이득이 크게 달라진다 | `coreinfo` 또는 CPU 제조사 문서, §8.2 INT8/FP32 비교 |
| 5 | Bun 1.4.2 + `onnxruntime-node` 동작 | Bun 후보의 전제 | §8.7, Windows x64 CPU 프리빌트로 추론 1회 |
| 6 | Bun 단일 exe에 ONNX Runtime 네이티브 의존성 포함 | 배포 전략의 전제 | §8.7 컴파일 후 모델 로드·추론 |
| 7 | SQLite 3.49.1 WAL-reset 버그 노출 | 낮은 확률이지만 데이터 손상 | 단일 연결 vs 다중 연결·checkpoint 동시 부하, `integrity_check` |
| 8 | Windows Defender/백신이 모델·DB I/O에 주는 영향 | 콜드 로드 60s/지연 변동 | 데이터 디렉터리 제외 전후 비교 |
| 9 | opencode 다중 세션과 서비스의 동시 메모리 | 13.1GiB 예산의 실제 경쟁자 | opencode 1/2/3 세션 + 서비스 soak |
| 10 | 600ms 예산이 임베딩 포함인지 결정만인지 | 설계 해석이 갈린다 | 제품 요구 재확인, 요청 경로별 예산 분리 |
| 11 | 포트 8765가 다른 앱과 충돌하는 빈도 | 싱글턴/오류 UX | `Get-NetTCPConnection` 1주 샘플 |
| 12 | 모델 품질·보정(ECE) | 런타임이 아니라 모델 선택 문제 | 별도 리서치(2026-12-02-reward-scorers.md) |

---

## 10. 권장

### 권장 1 — C3 하이브리드 (opencode 플러그인=Bun, 서비스=Python)
- **결정**: v1 서비스는 **C3**로 간다. opencode 플러그인/런처는 Bun에 두고, 모델·DB를 소유하는 서비스는 Python 프로세스로 분리한다. 서비스 내부는 C1 구조(단일 프로세스·단일 추론 워커)를 그대로 쓴다.
- **이유**: HTTP·SQLite·네이티브 ONNX Runtime이 모두 검증된 Python 경로에 모이고, Bun은 이미 플러그인 호스트라 추가 런타임이 필요 없다. loopback hop 하나의 비용은 작다.
- **근거**: §1.3 1차 판정, §5.3 결론, §8.11.

### 권장 2 — C1 단일 Python 프로세스 (C3 클라이언트가 불필요할 때)
- **결정**: 플러그인 없이 단일 Python 프로세스만 띄우는 **C1**을 대체안으로 둔다. C3와 동일한 Python 서비스 구성을 직접 HTTP로 호출한다.
- **이유**: 구성 요소가 가장 적고, 모델·DB·양자화 도구가 한 언어에 모여 검증이 쉽다.
- **근거**: §1.1 C1, §5.1, §8.9.

### 탈락 후보와 이유
- **C2 (Bun 단일 프로세스)**: `Worker` API가 실험적이고, `onnxruntime-node` + Windows x64 CPU 프리빌트 + 단일 exe 조합을 이 PC에서 검증하지 않았다. 설치된 Bun 1.4.2도 이 저장소 요구(1.4.4)보다 낮다. v1에서 **탈락**.
- **C4 (C++/C# 네이티브)**: 이 PC 규모에서 빌드·크래시 덤프·Windows 배포 비용이 성능·메모리 이득을 넘는다. **탈락**.

### 신뢰도
- **전체 신뢰도: 중간(medium).** 런타임 선택 근거는 1차 문서(S1~S21)로 확인했지만, 이 PC의 ONNX Runtime CPU 지연·RSS는 아직 미측정이다(§9). 측정 전에는 §3·§4의 지연·메모리 수치를 확정값으로 쓰지 않는다. 지연·메모리 판정이 뒤집히면 권장 순서를 다시 연다.

### 구성
- **프로세스**: 1개. `uvicorn --workers 1` 또는 동등. `--reload` 금지.
- **스레드**: HTTP acceptor 2~4, 추론 워커 1, ORT `intra_op_num_threads=6`, `inter_op_num_threads=1`, `ORT_SEQUENTIAL`, `allow_spinning=0`.
- **큐**: `queue.Queue(maxsize=8)`, `put(timeout=0.6)`, `get(timeout=0.5)`, 종료 sentinel. 가득 차면 429.
- **모델**: 임베딩 1개(KURE-v1 또는 bge-m3) + 결정 1개(Laya English 또는 multilingual). 둘 다 상주하지 않는다. CPU에서는 FP16 금지, FP32 또는 INT8.
- **메모리**: 임베딩 INT8 우선, 서비스 RSS 목표 6GiB, 전체 소프트 10.5GiB/하드 11.5~12.0GiB. ORT arena는 측정 후 on/off.
- **SQLite**: WAL, `synchronous=NORMAL`, `busy_timeout=5000`, `foreign_keys=ON`, `cache_size=-65536`, 단일 연결·단일 writer, `BEGIN IMMEDIATE`, 유휴 checkpoint. `-wal`/`-shm`을 DB와 함께 백업.
- **SQLite 버전**: 가능하면 3.51.3+로 업그레이드. Python 3.12.10의 번들 3.49.1을 그대로 쓰면 WAL-reset 버그 수정 전임을 인지하고, 단일 연결·단일 writer·일일 백업으로 완화한다.
- **싱글턴**: `%LOCALAPPDATA%\experience-service\service.lock` + `msvcrt.locking(LK_NBLCK)`, `127.0.0.1:8765`, `/health` 500ms 확인. 충돌 시 기존 인스턴스 재사용 또는 명확한 오류. 다른 프로세스 kill 금지.
- **타임아웃**: 연결 1s, 큐 0.6s, 추론 소프트 3s/하드 10s, 모델 로드 60s, 종료 10s.
- **복구**: supervisor가 비정상 종료를 감지해 재시작(5분 내 3회 제한). 비정상 종료 표시가 있으면 시작 시 `PRAGMA quick_check`; 정상 종료면 생략. 구조화 로그에 request_id, queue depth, RSS, DB busy, model load time을 남긴다.

### 릴리스 전 통과 기준
1. §8.2로 결정·임베딩 p50/p95를 측정해 **결정 600ms, 합계 2s** 목표를 확인한다.
2. §8.3으로 두 모델 상주 RSS가 **6GiB 이하**, 전체 10.5GiB 이하인지 30분 측정한다.
3. §8.4로 8 동시 요청에서 429가 정상 발생하고 p95가 2s를 넘지 않는지 확인한다.
4. §8.5로 두 번째 인스턴스가 DB를 건드리지 못하는지 확인한다.
5. §8.6으로 `integrity_check=ok`, WAL checkpoint, 강제 종료 후 재기동 복구를 확인한다.
6. 24시간 soak에서 RSS 증가·WAL 증가·큐 적체·크래시 0을 확인한다.

### 결정을 바꿀 조건
- 이 PC에서 **Bun 1.4.4+ + `onnxruntime-node` + 단일 exe**가 안정적으로 통과하고, Python 대비 RSS/기동/배포 이득이 측정으로 증명되면 C2로 전환한다.
- 측정 p95가 2s를 넘거나 RSS가 10.5GiB를 넘으면 모델을 더 줄인다(임베딩 INT8, 결정 체크포인트 1개, 컨텍스트 512).
- SQLite 3.51.3+로 올릴 수 없고 다중 연결이 필요해지면 WAL 대신 rollback journal 또는 별도 DB 프로세스를 재검토한다.
- 13.1GiB가 아니라 더 큰 RAM/GPU 환경이 되면 FP32/GPU/다중 워커 선택지를 다시 연다.

---

## 출처

모든 URL은 2026-12-02에 직접 열어 본문을 확인했다. 404였던 URL은 싣지 않았다. **1차 출처 21개**(S1~S21)와 모델 카드 3개(S22~S24)다. `1차`는 제품/표준 문서, `모델 카드`는 Hugging Face 카드다.

| # | 출처 | URL | 접근일 | 구분 | 사용한 내용 |
|---|---|---|---|---|---|
| S1 | ONNX Runtime — Thread management | https://onnxruntime.ai/docs/performance/tune-performance/threading.html | 2026-12-02 | 1차 | intra/inter 스레드 기본값, spinning, affinity |
| S2 | ONNX Runtime — Quantize ONNX models | https://onnxruntime.ai/docs/performance/model-optimizations/quantization.html | 2026-12-02 | 1차 | dynamic/static, INT4, "not loss-less", S8S8 QOperator 경고 |
| S3 | ONNX Runtime — Memory consumption | https://onnxruntime.ai/docs/performance/tune-performance/memory.html | 2026-12-02 | 1차 | shared arena, mimalloc |
| S4 | ONNX Runtime — Node.js binding | https://onnxruntime.ai/docs/get-started/with-javascript/node.html | 2026-12-02 | 1차 | `onnxruntime-node`, Windows x64 CPU 프리빌트 |
| S5 | ONNX Runtime — Python API | https://onnxruntime.ai/docs/api/python/api_summary.html | 2026-12-02 | 1차 | `SessionOptions`, `enable_cpu_mem_arena`, `RunOptions.terminate` |
| S6 | ONNX Runtime — Float16 and mixed precision | https://onnxruntime.ai/docs/performance/model-optimizations/float16.html | 2026-12-02 | 1차 | CPU EP는 float16 ops 미지원, mixed precision은 GPU 필요 |
| S7 | ONNX Runtime — Architecture | https://onnxruntime.ai/docs/reference/high-level-design.html | 2026-12-02 | 1차 | "Multiple threads can invoke Run() on the same inference session" |
| S8 | Python 3.12 — sqlite3 | https://docs.python.org/3.12/library/sqlite3.html | 2026-12-02 | 1차 | timeout=5.0, check_same_thread, threadsafety 0/1/3 |
| S9 | Python 3.12 — threading | https://docs.python.org/3.12/library/threading.html | 2026-12-02 | 1차 | GIL, 한 번에 한 스레드만 Python 코드 실행 |
| S10 | Python 3.12 — queue | https://docs.python.org/3.12/library/queue.html | 2026-12-02 | 1차 | maxsize, put/get timeout, Windows 인터럽트 불가 대기 |
| S11 | Python 3.12 — socket | https://docs.python.org/3.12/library/socket.html | 2026-12-02 | 1차 | 플랫폼 의존 소켓 동작, `create_server` |
| S12 | Python 3.12 — msvcrt | https://docs.python.org/3.12/library/msvcrt.html | 2026-12-02 | 1차 | `locking`, `LK_NBLCK`, Windows 파일 잠금 |
| S13 | SQLite — Write-Ahead Logging | https://www.sqlite.org/wal.html | 2026-12-02 | 1차 | WAL 동시성, checkpoint, `SQLITE_BUSY`, WAL-reset 버그(3.51.3 수정) |
| S14 | SQLite — File Locking And Concurrency | https://www.sqlite.org/lockingv3.html | 2026-12-02 | 1차 | 5개 잠금 상태, hot journal, Windows `LockFile` |
| S15 | SQLite — Transactions | https://www.sqlite.org/lang_transaction.html | 2026-12-02 | 1차 | read/write 트랜잭션, `BEGIN IMMEDIATE`, `SQLITE_BUSY` |
| S16 | SQLite — Set A Busy Timeout | https://www.sqlite.org/c3ref/busy_timeout.html | 2026-12-02 | 1차 | busy handler, ms 대기 후 `SQLITE_BUSY` |
| S17 | Bun — SQLite | https://bun.com/docs/runtime/sqlite | 2026-12-02 | 1차 | `bun:sqlite`, 동기 API, WAL, Windows sidecar |
| S18 | Bun — Server | https://bun.com/docs/runtime/http/server | 2026-12-02 | 1차 | `Bun.serve`, idleTimeout 10s, graceful `stop()` |
| S19 | Bun — Workers | https://bun.com/docs/runtime/workers | 2026-12-02 | 1차 | Worker API 실험적 경고 |
| S20 | Bun — Node-API | https://bun.com/docs/runtime/node-api | 2026-12-02 | 1차 | Node-API 자체 구현, "most" 확장 동작 |
| S21 | Bun — Single-file executable | https://bun.com/docs/compiler/executables | 2026-12-02 | 1차 | `--compile`, Windows target, `.node` 임베드, SQLite |
| S22 | Laya model card | https://huggingface.co/convaiinnovations/laya | 2026-12-02 | 모델 카드 | 421M/322M, 0.81GB/0.65GB, CPU 193~464ms, 600ms 논의 |
| S23 | KURE-v1 model card | https://huggingface.co/nlpai-lab/KURE-v1 | 2026-12-02 | 모델 카드 | 0.6B, 1024차원, 8192 컨텍스트 |
| S24 | BGE-M3 model card | https://huggingface.co/BAAI/bge-m3 | 2026-12-02 | 모델 카드 | 1024차원, 8192 컨텍스트, 100+ 언어 |

### 출처 사용상 주의

- S22의 CPU 193~464ms는 벤더가 공개한 값이며, 이 PC의 측정값이 아니다.
- S13의 WAL-reset 버그는 "가능성이 낮다"고 SQLite가 밝혔지만, 3.49.1은 수정판이 아니다. 버전 확인은 §8.1로 한다.
- S17의 Bun SQLite 성능 벤치마크는 M1 macOS에서 측정된 것이다. Windows 이 PC에 그대로 적용하지 않는다.
- S7의 스레드 안전 문장은 CPU EP 구성의 근거로만 쓴다. 모든 execution provider에 일반화하지 않는다.
- 라이선스: 인용한 1차 문서(S1~S21)와 모델 카드(S22~S24)는 각 배포처의 공개 라이선스(Apache-2.0, MIT 등)를 따르며, 이 보고서는 본문 인용만 한다.
