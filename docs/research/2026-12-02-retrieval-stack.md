# 검색 스택 리서치: SQLite FTS5 trigram + sqlite-vec 하이브리드 (2026-12-02)

**범위와 검증 환경**

이 문서는 로컬 우선(local-first) 검색 스택을 10k/100k 청크 규모에서 운용할 수 있는지 판단하기 위한 리서치다. 대상은 SQLite FTS5 trigram, SQLite FTS5 unicode61, sqlite-vec `vec0`, 그리고 세 결과를 RRF(Reciprocal Rank Fusion)로 합치는 하이브리드다. 한국어 질의에서 1~2자 질의, 조사가 붙은 토큰, 복합명사, NFC/NFD 정규화 차이를 중점적으로 확인했다.

측정 환경은 다음과 같다. 수치는 이 환경의 실측이며 다른 하드웨어·SQLite 빌드·콜드 캐시에서는 달라질 수 있다.

| 항목 | 값 |
|---|---|
| CPU | AMD Ryzen 7 7735HS, 8 cores / 16 logical processors, 3.2 GHz |
| OS | Windows (win32) |
| Python | 3.12.10 |
| SQLite (Python `sqlite3`) | 3.49.1, `ENABLE_FTS5` 포함 |
| SQLite CLI | 3.53.4, 이 빌드는 FTS5 미포함 |
| sqlite-vec | 미설치 (vec0 실제 질의 지연·recall 미측정) |
| 코퍼스 | 합성 한국어 10,000/100,000 문서, 문서당 40단어(약 200자) + `docNNNNN` |
| 측정 방식 | in-process, `journal_mode=off`, `synchronous=off`, 웜 캐시, `ORDER BY rank LIMIT 10`, 30~40회 반복 |

**검증한 1차 출처**

아래 URL은 2026-12-02에 직접 접근해 내용을 확인한 것만 적는다. 접근 실패(403/404)한 URL은 제외했다.
**라이선스**: 이 문서는 1차 출처의 배포 조건을 따른다. SQLite 문서 S1·S7은 퍼블릭 도메인이고, S2~S5는 sqlite-vec 저장소 문서, S6은 저자 배포 논문 PDF, S8은 Unicode Consortium UAX 문서다. 본문은 요약·인용에 한정하고 원문을 재배포하지 않는다. 이 문서의 SQL·Python 예제는 별도 표기가 없는 한 이 저장소 정책을 따른다.

| ID | 출처 | URL | 접근일 | 이 문서에서 사용한 내용 |
|---|---|---|---|---|
| S1 | SQLite FTS5 공식 문서 | https://www.sqlite.org/fts5.html | 2026-12-02 | trigram tokenizer, 3자 미만 미매치, unicode61 토큰 규칙, `detail=none`, LIKE/GLOB 인덱스, bm25, 토큰 최대 길이 |
| S2 | sqlite-vec GitHub README | https://github.com/asg017/sqlite-vec | 2026-12-02 | pre-v1, float/int8/bit, `vec0`, pure C, SQLite가 도는 곳에서 동작 |
| S3 | sqlite-vec `vec0` 문서 | https://alexgarcia.xyz/sqlite-vec/features/vec0.html | 2026-12-02 | metadata/partition/auxiliary 컬럼, 최대 개수, 연산자 제한, 파티션 과분할 경고 |
| S4 | sqlite-vec KNN 문서 | https://alexgarcia.xyz/sqlite-vec/features/knn.html | 2026-12-02 | `vec0` vs 수동 KNN, `distance_metric=cosine`, `k = ?`, SQLite 3.41+ `LIMIT` |
| S5 | sqlite-vec Binary Quantization | https://alexgarcia.xyz/sqlite-vec/guides/binary-quant.html | 2026-12-02 | 현재 brute-force only, 32x 크기 감소, oversampling/re-scoring 필요 |
| S6 | RRF 원논문 (Cormack et al., SIGIR 2009) | https://plg.uwaterloo.ca/~gvcormac/cormacksigir09-rrf.pdf | 2026-12-02 | RRF 점수식, `k = 60`, TREC/LETOR 실험 결과 |
| S7 | SQLite Query Optimizer Overview (LIKE 최적화) | https://www.sqlite.org/optoverview.html | 2026-12-02 | LIKE 최적화가 인덱스를 쓰는 조건, trigram 인덱스와 LIKE/GLOB의 관계 |
| S8 | Unicode UAX #15 Normalization Forms | https://www.unicode.org/reports/tr15/ | 2026-12-02 | NFC/NFD 정규화 정의, 동등 문자열의 유일 바이너리 표현 |

---

## 1. 후보

| 후보 | 한국어 동작 | 인덱스·메모리 | 질의 지연(실측/추정) | 운영 특성 | 판정 |
|---|---|---|---|---|---|
| A. FTS5 trigram 단독 | 3자 이상 부분 문자열은 매치. 1~2자 질의는 0건(S1, 실측) | 10k 10.24 MB, 100k 78.19 MB(실측) | 10k 공통어 p50 16.06 ms, 100k 공통어 p50 228.56 ms(실측) | 추가 확장 없음. `detail=none`은 3자 초과 토큰 질의 불가 | 한국어 단독으로는 부족(S1, S7) |
| B. FTS5 unicode61 + prefix | 조사·복합명사에서 full token 불일치. `검색` vs `검색은` 0건, `검색*` 1건(실측) | 10k 5.62 MB(실측) | 10k token p50 16.38 ms, prefix p50 20.41 ms(실측) | 형태소 분석 없음. prefix가 오탐을 늘림 | 2자·단어 질의 보조로 유효(S1, S8) |
| C. sqlite-vec 단독 | 의미 검색. 한국어 형태소와 무관 | 768d float32 기준 10k 30.72 MB, 100k 307.2 MB(계산) | brute-force O(N·d). 100k×768은 수십~수백 ms 추정, 미측정 | pre-v1, ANN 없음, 단일 프로세스 SQLite에 의존 | 100k 이하 보조 검색으로 유효(S2, S4) |
| D. A+B+C + RRF | 2자 이하=단어/prefix, 3자 이상=trigram+vector, 의미 보완 | A+B+C 합계. 100k 768d float32 약 387 MB(계산+실측) | FTS 지연 + vector 지연 + RRF 병합(수 ms) | 쓰기 경로·스키마·재색인 절차가 늘어남 | 10k~100k의 기본 후보(S1, S2, S6) |
| E. 외부 ANN(Qdrant/LanceDB/FAISS/pgvector) | 언어 중립. 필터·샤딩·수평 확장 | 벡터 + ANN 그래프/양자화 | ANN은 sub-100 ms 가능, 미측정 | 별도 서비스·백업·버전 관리 필요 | 1M+ 또는 p95<100 ms일 때(S2, S3) |

**후보에서 제외한 것**

- FTS3/FTS4: FTS5 대비 trigram·bm25·외부 콘텐츠 제어가 약하고, 이 저장소의 SQLite 빌드에서 별도 이점이 없다.
- `LIKE '%...%'` 전체 스캔: 10k에서도 선형 스캔이 필요하고, 인덱스 최적화가 없다. FTS5 trigram이 LIKE/GLOB을 인덱싱할 수 있다는 S1의 범위 안에서만 대체한다.
- Elasticsearch/OpenSearch: 한국어 형태소 분석기 이점은 크지만, 로컬 우선·단일 파일 목표와 운영 비용이 맞지 않는다.

---

## 2. 스펙

### 2.1 목표

- 10k 청크: 단일 SQLite 파일, p95 100 ms 이하를 목표.
- 100k 청크: 단일 SQLite 파일, p95 200~300 ms를 목표. p95<100 ms가 필요하면 외부 ANN 또는 사전 필터가 필요하다.
- 한국어: 2자 질의를 버리지 않는다. 3자 이상은 부분 문자열, 2자 이하는 단어/prefix로 라우팅한다.
- 쓰기: 단일 writer. WAL로 reader 동시성을 확보한다.
- 재현: 임베딩 모델·차원·정규화·토크나이저 버전을 메타데이터에 기록한다.

### 2.2 스키마

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE chunks (
  id         INTEGER PRIMARY KEY,
  doc_id     TEXT NOT NULL,
  text       TEXT NOT NULL,          -- 원문(표시용)
  text_nfc   TEXT NOT NULL,          -- NFC 정규화(색인용)
  lang       TEXT NOT NULL DEFAULT 'ko',
  meta_json  TEXT
);

-- 3자 이상 부분 문자열용
CREATE VIRTUAL TABLE fts_tri USING fts5(
  text_nfc,
  content = 'chunks',
  content_rowid = 'id',
  tokenize = 'trigram'
);

-- 2자·단어·prefix용
CREATE VIRTUAL TABLE fts_word USING fts5(
  text_nfc,
  content = 'chunks',
  content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);

-- 의미 검색용
CREATE VIRTUAL TABLE vec_chunks USING vec0(
  chunk_id INTEGER PRIMARY KEY,
  embedding FLOAT[768] distance_metric = cosine
);
```

`vec0`의 `distance_metric=cosine`과 `k = ?`는 S4에서 확인했다. `FLOAT[768]`은 예시이며, 임베딩 모델 차원에 맞춘다. `vec0`은 차원을 엄격히 검사하므로 모델 교체 시 별도 테이블·재색인이 안전하다.

### 2.3 외부 콘텐츠 트리거

FTS5 external-content 테이블은 원본 테이블과 색인을 동기화하는 트리거가 필요하다. 트리거가 없으면 원본만 바뀌고 검색 결과는 stale해진다.

```sql
CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO fts_tri(rowid, text_nfc)  VALUES (new.id, new.text_nfc);
  INSERT INTO fts_word(rowid, text_nfc) VALUES (new.id, new.text_nfc);
END;

CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO fts_tri(fts_tri, rowid, text_nfc)
    VALUES ('delete', old.id, old.text_nfc);
  INSERT INTO fts_word(fts_word, rowid, text_nfc)
    VALUES ('delete', old.id, old.text_nfc);
END;

CREATE TRIGGER chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO fts_tri(fts_tri, rowid, text_nfc)
    VALUES ('delete', old.id, old.text_nfc);
  INSERT INTO fts_word(fts_word, rowid, text_nfc)
    VALUES ('delete', old.id, old.text_nfc);
  INSERT INTO fts_tri(rowid, text_nfc)  VALUES (new.id, new.text_nfc);
  INSERT INTO fts_word(rowid, text_nfc) VALUES (new.id, new.text_nfc);
END;
```

토크나이저를 바꾸면 기존 색인은 재사용할 수 없다. `INSERT INTO fts_tri(fts_tri) VALUES('rebuild')`로 재색인하거나, 새 테이블을 만들어 채운 뒤 교체한다. `detail`, `tokenize` 변경도 재색인 대상이다.

### 2.4 질의 흐름

1. 질의를 NFC로 정규화한다. 사용자 입력의 FTS5 연산자(`"`, `*`, `(`, `)`, `AND`, `OR`, `NOT`, `NEAR`)는 응용에서 quoted phrase로 감싼다.
2. 질의 길이(공백 제외 문자 수)로 라우팅한다.
   - 1~2자: `fts_word`의 prefix 질의(`"검색"*`)와 vector를 사용한다.
   - 3자 이상: `fts_tri`, `fts_word`, vector를 모두 사용한다.
3. 각 검색기에서 상위 50개(`depth=50`)를 가져온다.
4. RRF로 합친다. `k=60`은 S6의 파일럿 값이다.
5. 상위 10개를 반환한다. 동점은 `chunk_id` 오름차순으로 깬다.
6. 필요하면 메타데이터 필터(언어, 문서 ID, 날짜)를 각 검색기 안에서 먼저 적용한다. 사후 필터는 후보가 고갈될 수 있다.

```sql
WITH
fts AS (
  SELECT chunk_id, rk FROM (
    SELECT rowid AS chunk_id,
           rank() OVER (ORDER BY bm25(fts_tri)) AS rk
    FROM fts_tri
    WHERE fts_tri MATCH :q
  ) ORDER BY rk LIMIT 50
),
word AS (
  SELECT chunk_id, rk FROM (
    SELECT rowid AS chunk_id,
           rank() OVER (ORDER BY bm25(fts_word)) AS rk
    FROM fts_word
    WHERE fts_word MATCH :q
  ) ORDER BY rk LIMIT 50
),
vec AS (
  SELECT chunk_id,
         rank() OVER (ORDER BY distance) AS rk
  FROM vec_chunks
  WHERE embedding MATCH :qv AND k = 50
),
fused AS (
  SELECT chunk_id, SUM(1.0 / (60.0 + rk)) AS score
  FROM (
    SELECT chunk_id, rk FROM fts
    UNION ALL SELECT chunk_id, rk FROM word
    UNION ALL SELECT chunk_id, rk FROM vec
  )
  GROUP BY chunk_id
)
SELECT c.id, c.doc_id, substr(c.text, 1, 200) AS preview, f.score
FROM fused f
JOIN chunks c ON c.id = f.chunk_id
ORDER BY f.score DESC, c.id ASC
LIMIT 10;
```

`vec0`의 `LIMIT` 직접 사용은 SQLite 3.41+에서만 동작한다(S4). 호환성을 위해 `k = 50`을 명시한다. `rank() OVER`는 SQLite 3.25+가 필요하다.

### 2.5 파라미터 출발값

| 파라미터 | 출발값 | 근거/비고 |
|---|---|---|
| 청크 크기 | 300~600 토큰, overlap 80 | 일반적 출발값. 이 문서에서 실측하지 않음 |
| 임베딩 차원 | 768 | 768d float32 = 3 KB/청크 |
| 거리 | cosine | S4 예시. 임베딩을 L2 정규화하면 내적과 동등 |
| RRF k | 60 | S6 |
| 후보 depth | 50/검색기 | recall/latency trade-off. 미검증 |
| 최종 top-k | 10 | UI/LLM 컨텍스트 기준 |
| FTS trigram detail | `full` | `none`은 3자 초과 토큰 질의 불가(S1) |
| FTS word tokenizer | `unicode61 remove_diacritics 2` | 한국어에는 diacritic이 없지만, 다국어 혼합 코퍼스 대비 |
| `cache_size` | -65536 (64 MB) | 100k에서 page cache 확보. RAM에 맞게 조정 |
| 배치 insert | 500행/트랜잭션 | WAL 크기·락 시간 제어 |
| bulk 후 | `optimize` | 색인 병합. 서비스 중에는 부하를 보고 스케줄 |

---

## 3. CPU 지연

### 3.1 실측

| 데이터 | 검색기/질의 | 매치 수 | p50 | p95 | max |
|---|---|---:|---:|---:|---:|
| 10k | trigram, `형태소`(3자, 공통어) | 9,714/10,000 | 16.06 ms | 20.24 ms | 20.43 ms |
| 10k | trigram, `doc09999`(희소어) | 1 | 0.19 ms | 0.28 ms | 1.46 ms |
| 10k | trigram `detail=none`, `형태소` | 9,714 | 90.08 ms | 139.36 ms | 504.37 ms |
| 10k | unicode61 token, `형태소` | 9,714 | 16.38 ms | 48.27 ms | 76.28 ms |
| 10k | unicode61 prefix, `형태소*` | 9,714 | 20.41 ms | 56.56 ms | 96.20 ms |
| 100k | trigram, `형태소`(공통어) | 약 97k | 228.56 ms | 436.83 ms | 743.19 ms |
| 100k | trigram, `doc99999`(희소어) | 1 | 0.42 ms | 0.65 ms | 4.54 ms |

삽입 시간은 10k 0.24 s, 100k 6.79 s였다(최적화 전, `journal_mode=off`). 이 수치는 인덱스 구축 자체의 하한에 가깝고, 실제 서비스의 WAL·동기화·트리거·임베딩 생성 비용은 포함하지 않는다.

### 3.2 해석

- **공통어 질의가 최악**이다. `형태소`는 문서의 97%에 등장하므로 doclist가 거의 전체이고, `ORDER BY rank`가 모든 매치에 bm25를 계산한다. 100k에서 p50 229 ms, p95 437 ms는 "검색어가 흔할수록 느리다"는 전형적인 FTS 비용이다.
- **희소어 질의는 빠르다**. 0.42 ms 수준이다. 평균만 보면 실제 사용자 체감을 놓친다. 벤치마크는 질의 빈도 분포(common/rare/2자/자연어)로 나눠야 한다.
- **`detail=none`이 더 느렸다**. 10k에서 p50 90 ms로 `detail=full`의 약 5.6배였다. 공간은 4.92 MB로 줄지만(10.24 MB → 4.92 MB), 질의 중 doclist 처리 방식이 달라지는 것으로 보인다. 또한 `detail=none`은 3자 초과 토큰 질의와 phrase 질의를 지원하지 않는다(S1, 실측 오류 `fts5: phrase queries are not supported (detail!=full)`). 일반 검색에는 `full`을 권장한다.
- **unicode61 prefix는 2자 질의의 안전판**이다. `검색*`은 `검색은`에 매치했다. 다만 prefix는 `검색기` 같은 다른 단어도 매치하므로 precision이 떨어진다.
- **vector 지연은 미측정**이다. `sqlite-vec`은 brute-force이므로 질의당 `N×d` 거리 계산이 필요하다(S5). 100k×768 float32는 76.8M MAC(약 154 MFLOP)이다. SIMD 효율 10 GFLOP/s면 약 15 ms, 1 GFLOP/s면 약 150 ms로 추정된다. 이는 계산상 추정이며 실측이 아니다.
- **RRF 병합 비용은 작다**. 후보 150개(3×50)를 정렬·합산하는 비용은 1 ms 미만으로 추정된다. 지연의 지배 항은 FTS doclist와 vector scan이다.
- **질의 임베딩 비용은 별도**다. 로컬 모델이면 수 ms~수십 ms, 원격 API면 20~200 ms+네트워크가 추가된다. 검색 DB 지연만 보고 전체 UX를 판단하면 안 된다.

---

## 4. 메모리

### 4.1 벡터 저장량 공식

- float32: `4 × d` bytes/chunk
- int8: `1 × d` bytes/chunk
- bit: `ceil(d / 8)` bytes/chunk
- row overhead: rowid·길이·페이지 헤더 등 대략 8~24 bytes/chunk (구현·스키마에 따라 다름)

| 차원 | 형식 | 10k | 100k |
|---:|---|---:|---:|
| 384 | float32 | 15.36 MB | 153.6 MB |
| 384 | int8 | 3.84 MB | 38.4 MB |
| 384 | bit | 0.48 MB | 4.8 MB |
| 768 | float32 | 30.72 MB | 307.2 MB |
| 768 | int8 | 7.68 MB | 76.8 MB |
| 768 | bit | 0.96 MB | 9.6 MB |
| 1024 | float32 | 40.96 MB | 409.6 MB |
| 1024 | int8 | 10.24 MB | 102.4 MB |
| 1024 | bit | 1.28 MB | 12.8 MB |

### 4.2 인덱스 크기 실측

| 데이터 | 테이블 | 파일 크기 | 페이지 수(4 KiB) | 문서당 |
|---|---|---:|---:|---:|
| 10k | FTS5 trigram, `detail=full` | 10,244,096 B (9.77 MiB) | 2,501 | 약 1.0 KB |
| 10k | FTS5 trigram, `detail=none` | 4,923,392 B (4.70 MiB) | 1,202 | 약 0.49 KB |
| 10k | FTS5 unicode61 | 5,615,616 B (5.36 MiB) | 1,371 | 약 0.56 KB |
| 100k | FTS5 trigram, `detail=full` | 78,188,544 B (74.57 MiB) | 19,089 | 약 0.78 KB |

trigram은 같은 코퍼스에서 unicode61보다 약 1.8배 컸다(10k: 10.24 MB vs 5.62 MB). 100k에서 trigram만 78 MB다. 여기에 벡터와 원문·메타데이터가 더해진다.

### 4.3 10k/100k 작업 집합

| 구성 | 벡터 | FTS trigram | 메타·원문(추정) | 합계(대략) |
|---|---:|---:|---:|---:|
| 10k, 768d float32 | 30.72 MB | 10.24 MB | 1~3 MB | **42~44 MB** |
| 100k, 768d float32 | 307.2 MB | 78.19 MB | 2~5 MB | **387~390 MB** |
| 100k, 768d int8 | 76.8 MB | 78.19 MB | 2~5 MB | **157~160 MB** |
| 100k, 768d bit | 9.6 MB | 78.19 MB | 2~5 MB | **90~93 MB** |

SQLite page cache를 64 MB로 잡으면 100k float32는 약 450 MB, int8은 약 220 MB, bit는 약 155 MB의 작업 집합을 예상한다. OS page cache와 `mmap_size`를 쓰면 RSS와 파일 캐시가 중복 계산될 수 있으므로, 배포 전 `PRAGMA cache_size`, `mmap_size`, 실제 RSS를 함께 측정한다.

binary quantization은 32x 크기 감소를 주장하지만(S5), 1비트로 줄이는 만큼 품질 손실이 있고 oversampling·re-scoring이 필요하다(S5). 메모리만 보고 bit를 선택하면 recall이 떨어질 수 있다.

---

## 5. 언어 근거

### 5.1 unicode61은 한국어 조사·복합명사에 약하다

S1은 unicode61이 "연속된 토큰 문자 실행(contiguous run)"을 하나의 토큰으로 본다고 설명한다. 한글은 토큰 문자이므로 `검색은`, `한국어검색은`은 각각 하나의 토큰이 된다. 그래서 `검색`이라는 full token 질의는 `검색은`에 매치하지 않는다.

실측:

| 문서 | 질의 | 결과 |
|---|---|---:|
| `검색은 형태소 분석` | `검색` | 0 |
| `검색은 형태소 분석` | `검색*` | 1 |
| `한국어검색은 중요합니다` | `한국어` | 0 |
| `한국어검색은 중요합니다` | `한국어*` | 1 |

이것이 2자 질의를 살리기 위해 `fts_word` + prefix가 필요한 이유다. 다만 prefix는 `검색기`, `검색어` 등도 매치하므로 precision 비용이 있다.

### 5.2 trigram은 3자 미만을 버린다

S1은 trigram이 "연속된 3개 문자의 시퀀스"를 토큰으로 만들고, "3개 미만 유니코드 문자의 부분 문자열은 full-text 질의에서 어떤 행도 매치하지 않는다"고 명시한다. 실측도 같다.

| 질의 | 문자 수 | trigram 매치 |
|---|---:|---:|
| `검` | 1 | 0 |
| `검색` | 2 | 0 |
| `한국어` | 3 | 9,714/10,000 |
| `데이터베이스` | 6 | 9,688/10,000 |

한국어 검색어는 `검색`, `문서`, `벡터`, `색인`처럼 2음절인 경우가 흔하다. 순수 trigram은 이들을 전부 0건으로 만든다. 이것이 하이브리드의 핵심 근거다.

### 5.3 NFC/NFD 정규화가 필요하다

FTS5는 유니코드 정규화를 자동으로 하지 않는다. 같은 `검색`이라도 완성형(NFC, U+AC80 U+C0C9)과 조합형(NFD, U+1100 U+1165 U+11B7 U+1109 U+1162 U+11A8)은 다른 바이트·다른 trigram이 된다.

실측:

| 문서 정규화 | 질의 정규화 | trigram | unicode61 |
|---|---|---|---:|
| NFD | NFC | 0 | 0 |
| NFD | NFD | 1 | 1 |

따라서 색인·질의 양쪽에서 NFC로 정규화한다. 원문은 표시용으로 보존하고, `text_nfc`만 FTS에 넣는다.

### 5.4 형태소 분석은 선택 사항이지 기본이 아니다

FTS5의 porter stemming은 영어용이다(S1). 한국어 형태소 분석기(Kiwi, MeCab-ko 등)를 붙이면 `검색은` → `검색 + 은`처럼 분리해 precision을 높일 수 있다. 그러나 별도 프로세스·사전·버전 관리가 필요하고, 이 문서에서는 평가하지 않았다. 형태소 분석을 도입하려면 (a) 색인 토큰을 형태소로 바꾸고 (b) 원문 복원·하이라이트를 위해 원문 오프셋을 저장하고 (c) 분석기 버전 변경 시 전체 재색인하는 절차가 필요하다.

결론적으로 기본 스택은 "trigram(3자 이상 부분 문자열) + unicode61 prefix(2자·단어) + vector(의미)"로 두고, 형태소 분석은 품질 요구가 확인될 때 선택적으로 추가한다.

---

## 6. 실패 모드

| # | 실패 모드 | 증상 | 탐지 | 완화 |
|---:|---|---|---|---|
| 1 | 1~2자 trigram 질의 | 결과 0건 | 질의 길이 로그, 골든셋의 2자 질의 recall | 2자 이하는 `fts_word` prefix/LIKE 또는 별도 bigram 인덱스로 라우팅 |
| 2 | `detail=none`에서 긴 토큰·phrase | `fts5: phrase queries are not supported (detail!=full)` | 질의 오류 로그 | 일반 검색은 `detail=full`. `none`은 LIKE/GLOB 전용으로 제한 |
| 3 | NFC/NFD 불일치 | 동일 단어인데 0건 | 정규화 전후 해시 비교 | 쓰기·질의 모두 `unicodedata.normalize('NFC', ...)` |
| 4 | 외부 콘텐츠 트리거 누락 | 원문은 최신인데 검색 결과가 과거 | `chunks`와 FTS row count·내용 대조 | INSERT/UPDATE/DELETE 트리거, 주기적 integrity check |
| 5 | 토크나이저·`detail` 변경 | 기존 색인이 새 설정과 불일치 | 스키마 메타데이터와 실제 `sqlite_master` 비교 | `rebuild` 또는 새 테이블 생성 후 교체, 마이그레이션 문서화 |
| 6 | FTS5 미포함 SQLite 빌드 | `no such module: fts5` | 시작 시 `pragma compile_options` 확인 | FTS5 포함 빌드 고정. 이 PC의 CLI 3.53.4는 FTS5 미포함, Python 3.49.1은 포함이었다 |
| 7 | `vec0` 메타데이터 연산자 제한 | `LIKE`/`GLOB`/`REGEXP`에서 오류 또는 잘못된 결과 | 질의 플랜·오류 로그 | `= != > >= < <=`만 사용(S3). 텍스트 부분 일치는 FTS로 |
| 8 | 파티션 과분할 | KNN이 오히려 느려짐 | 파티션 키별 벡터 수 분포 | 파티션 키당 수백 개 이상일 때만 사용(S3). 최대 4개(S3) |
| 9 | `vec0` 버전 업그레이드 | pre-v1 breaking change | 릴리스 노트, 통합 테스트 | 버전 pin, 업그레이드 전 별도 DB에서 재현 |
| 10 | 단일 writer 병목 | 쓰기 중 `database is locked` | `busy_timeout`, WAL 크기, 쓰기 대기 시간 | WAL, `busy_timeout=5000`, 배치 500, writer 1개로 제한 |
| 11 | FTS5 질의 구문 주입 | 사용자 입력의 `"`/`*`/`NEAR`가 구문 오류·의도 밖 결과 | 4xx 오류, 질의 로그 | quoted phrase로 감싸고 `"`를 `""`로 escape |
| 12 | 임베딩 차원 불일치 | `vec0` insert/query 오류 | 차원 메타데이터 검사 | 모델·차원을 메타데이터에 고정, 차원별 테이블 분리 |
| 13 | 32 KB 초과 토큰 | 앞 32 KB만 색인되어 오매치 | 긴 문서·붙여쓴 텍스트 탐지 | 청킹, 최대 토큰 길이 제한(S1) |
| 14 | `LIKE ... ESCAPE` | trigram 인덱스를 못 씀 | EXPLAIN QUERY PLAN | ESCAPE 없는 형태로 정규화하거나 FTS 질의로 변환(S1) |

특히 6번은 로컬에서 실제로 재현됐다. 같은 PC에서 `sqlite3` CLI는 FTS5가 없었고 Python `sqlite3`는 FTS5가 있었다. 배포 전 `PRAGMA compile_options`와 `CREATE VIRTUAL TABLE ... USING fts5` 스모크 테스트가 필요하다.

---

## 7. 반대 증거

이 절은 "하이브리드가 답이다"라는 결론을 반박하는 증거를 모은 것이다. 결론을 유지하려면 아래 반증을 통과해야 한다.

### 7.1 "trigram이면 한국어 검색은 충분하다" — 반증됨

- 1자 `검`, 2자 `검색` 모두 0건이었다. 한국어 검색어의 상당수가 2음절이라는 점에서 치명적이다.
- trigram 인덱스는 같은 코퍼스에서 unicode61보다 1.8배 컸다(10.24 MB vs 5.62 MB, 10k).
- 부분 문자열 매치는 형태소 매치가 아니다. `검색기`와 `검색`을 구분하지 못하고, 조사 경계도 무시한다.

### 7.2 "sqlite-vec은 ANN 벡터 데이터베이스다" — 반증됨

- S5는 sqlite-vec이 "(currently) brute-force only"라고 명시한다. ANN 그래프·IVF 인덱스가 없다.
- 질의 비용은 `N×d`에 비례한다. 100k×768 float32는 307 MB를 스캔한다. 1M이면 약 3 GB다.
- S2는 pre-v1이며 breaking change를 예고한다. 프로덕션에서는 버전 pin과 마이그레이션 테스트가 필요하다.

### 7.3 "RRF는 항상 단일 검색기보다 좋다" — 조건부

- S6는 TREC 3/5/9와 LETOR 3에서 RRF가 Condorcet Fuse·CombMNZ·최고 단일 시스템보다 평균 4~5% 좋았다고 보고한다. 이 실험 범위에서는 강한 증거다.
- 그러나 RRF는 점수 크기를 버리고 순위만 쓴다. 한 검색기가 압도적으로 강하고 다른 검색기가 노이즈이면, 약한 검색기의 상위 항목이 강한 검색기의 2~3위를 밀어낼 수 있다.
- 두 검색기가 같은 문서를 거의 같은 순위로 반환하면(상관이 높으면) RRF의 이득은 작다. 반대로 서로 다른 후보를 내놓을 때 이득이 크다.
- 따라서 "RRF를 넣었으니 recall이 오른다"가 아니라, 골든셋에서 단일 검색기 대비 nDCG@10을 측정해야 한다.

### 7.4 "SQLite는 운영 부담이 없다" — 반증됨

- FTS5 토크나이저·`detail` 변경은 전체 재색인이다.
- 외부 콘텐츠 테이블은 트리거 동기화가 필요하고, 트리거를 빠뜨리면 stale 색인이 된다.
- 단일 writer다. WAL로 reader는 동시에 돌지만 writer는 직렬화된다.
- 확장 로딩(`.load vec0`)과 플랫폼별 바이너리 배포가 필요하다.

### 7.5 "10만 청크는 SQLite로 충분하다" — 조건부

- 100k trigram 인덱스는 78 MB, 768d float32 벡터는 307 MB다. 합계 약 390 MB로, 노트북에서는 가능하지만 모바일·저사양 컨테이너에는 부담이다.
- 공통어 질의 p50 229 ms, p95 437 ms였다. "검색 버튼 후 200 ms 이내"를 요구하면 이 수치는 미달이다.
- 희소어는 0.42 ms로 매우 빠르다. 질의 분포가 long-tail이면 100k도 충분할 수 있다. 반대로 공통어·자연어 질의가 많으면 부족하다.

### 7.6 "binary quantization은 공짜로 메모리를 줄인다" — 반증됨

- S5는 1비트 양자화가 32x 크기 감소를 주지만 "you're bound to lose a lot quality"라고 명시한다.
- oversampling과 re-scoring이 필요하고, re-scoring하려면 원본 float32 벡터를 별도로 보관해야 한다. 메모리 절감이 상쇄될 수 있다.
- 모델이 binary quantization에 맞춰 학습되지 않았다면 recall 손실이 더 클 수 있다(S5의 model support 항목).

### 7.7 "detail=none으로 공간을 줄이면 된다" — 반증됨

- 10k에서 10.24 MB → 4.92 MB로 절반이 되지만, p50은 16 ms → 90 ms로 느려졌다.
- 3자 초과 토큰 질의와 phrase 질의가 불가능하다. `데이터베이스` 같은 6자 토큰 질의에서 오류가 났다.
- LIKE/GLOB 전용이면 몰라도, 일반 하이브리드 검색에는 `full`이 맞다.

---

## 8. 재현 명령

### 8.1 FTS5 가용성 확인

```bash
python - <<'PY'
import sqlite3
con = sqlite3.connect(':memory:')
print('sqlite', sqlite3.sqlite_version)
print([r[0] for r in con.execute('pragma compile_options') if 'FTS' in r[0]])
con.execute("create virtual table t using fts5(x, tokenize=trigram)")
print('fts5 trigram OK')
PY
```

Windows PowerShell에서는 heredoc 대신 아래처럼 `check.py`로 저장해 실행한다.

```powershell
@'
import sqlite3
con = sqlite3.connect(':memory:')
print('sqlite', sqlite3.sqlite_version)
print([r[0] for r in con.execute('pragma compile_options') if 'FTS' in r[0]])
con.execute("create virtual table t using fts5(x, tokenize=trigram)")
print('fts5 trigram OK')
'@ | python -
```

### 8.2 한국어 동작 확인

```python
import sqlite3, unicodedata

s = "검색"
nfd = unicodedata.normalize("NFD", s)

con = sqlite3.connect(":memory:")
con.execute("create virtual table tri using fts5(body, tokenize=trigram)")
con.execute("create virtual table uni using fts5(body, tokenize=unicode61)")
con.executemany("insert into tri(rowid, body) values (?, ?)", [
    (1, "한국어 검색은 형태소 분석"),
    (2, nfd),
])
con.executemany("insert into uni(rowid, body) values (?, ?)", [
    (1, "검색은 형태소 분석"),
    (2, "한국어검색은 중요합니다"),
])

for q, label in [("검", "1자"), ("검색", "2자"), ("한국어", "3자")]:
    n = con.execute(f"select count(*) from tri where tri match '{q}'").fetchone()[0]
    print("trigram", label, n)

for q, label in [("검색", "full"), ("검색*", "prefix"), ("한국어", "full"), ("한국어*", "prefix")]:
    n = con.execute(f"select count(*) from uni where uni match '{q}'").fetchone()[0]
    print("unicode61", label, n)

print("NFC query vs NFD doc", con.execute("select count(*) from tri where tri match '검색' and rowid=2").fetchone()[0])
```

기대 결과(이 환경): trigram 1자 0, 2자 0, 3자 1 이상; unicode61 `검색` 0, `검색*` 1; NFC vs NFD 0.

### 8.3 10k/100k 벤치마크

`bench.py`로 저장한다. `N`을 10000 또는 100000으로 바꾼다.

```python
import sqlite3, os, random, statistics, time

N = 10000
path = f"bench{N}.sqlite"
if os.path.exists(path):
    os.remove(path)

words = ["검색", "인덱스", "벡터", "데이터베이스", "성능", "측정",
         "한국어", "형태소", "분석", "질의", "문서", "메모리"]

con = sqlite3.connect(path)
con.execute("pragma journal_mode=off")
con.execute("pragma synchronous=off")
con.execute("create virtual table t using fts5(body, tokenize=trigram)")

def gen(n):
    for i in range(n):
        rnd = random.Random(i)
        yield (" ".join(rnd.choice(words) for _ in range(40)) + f" doc{i:05d}",)

t0 = time.perf_counter()
con.executemany("insert into t(body) values (?)", gen(N))
con.commit()
print("insert_s", round(time.perf_counter() - t0, 2))

con.execute("insert into t(t) values('optimize')")
con.commit()
print("bytes", os.path.getsize(path))
print("pages", con.execute("pragma page_count").fetchone()[0])

for label, q in [("common", "형태소"), ("rare", f"doc{N-1:05d}")]:
    times = []
    sql = f"select rowid from t where t match '{q}' order by rank limit 10"
    for _ in range(30):
        t = time.perf_counter()
        con.execute(sql).fetchall()
        times.append((time.perf_counter() - t) * 1000)
    times.sort()
    print(label, "p50", round(statistics.median(times), 2),
          "p95", round(times[int(len(times) * 0.95) - 1], 2))
con.close()
```

```bash
# Linux/macOS/Git Bash — timeout을 반드시 준다
timeout 300 python bench.py

# Windows PowerShell — GNU timeout이 아니라 자체 timeout 명령이므로 그대로 실행
python bench.py
```

### 8.4 파일 크기·페이지 수 확인

```bash
python - <<'PY'
import sqlite3, os
p = "bench10000.sqlite"
con = sqlite3.connect(p)
print("bytes", os.path.getsize(p))
print("page_count", con.execute("pragma page_count").fetchone()[0])
print("page_size", con.execute("pragma page_size").fetchone()[0])
PY
```

`sqlite3` CLI로 읽을 때는 FTS5 모듈이 없어도 파일 크기·페이지 수는 볼 수 있다. 다만 `CREATE VIRTUAL TABLE`은 FTS5 빌드에서만 된다.

### 8.5 RRF SQL 스모크 테스트

vec0 확장 없이 RRF 식만 검증하려면 `vec_hits`를 일반 테이블로 대체한다. 아래는 두 리스트를 합치는 최소 예시다.

```sql
WITH a(id, rk) AS (VALUES (1,1),(2,2),(3,3)),
     b(id, rk) AS (VALUES (3,1),(1,2),(4,3)),
     fused AS (
       SELECT id, SUM(1.0/(60.0+rk)) AS score
       FROM (SELECT id,rk FROM a UNION ALL SELECT id,rk FROM b)
       GROUP BY id
     )
SELECT id, round(score, 6) FROM fused ORDER BY score DESC, id ASC;
```

기대: id 1과 3이 상위, id 2·4가 뒤따른다. 실제 `vec0`에서는 `vec_hits`를 `SELECT chunk_id, rank() OVER (ORDER BY distance) ... WHERE embedding MATCH :qv AND k = 50`로 바꾼다.

### 8.6 A. FTS5 trigram 단독 — 재현 태그

- 다운로드 ID: SQLite FTS5 내장 (별도 패키지 없음, Python `sqlite3` 사용)
- 양자화: 해당 없음 (텍스트 인덱스, 벡터 양자화 대상 아님)
- 실행 명령:
```bash
timeout 300 python bench.py --tokenizer trigram
```
- 측정: `bench.py`가 p50/p95 지연과 인덱스 바이트를 기록한다.

### 8.7 B. FTS5 unicode61 + prefix — 재현 태그

- 다운로드 ID: SQLite FTS5 내장 (`unicode61` tokenizer)
- 양자화: 해당 없음 (텍스트 인덱스)
- 실행 명령:
```bash
timeout 300 python bench.py --tokenizer unicode61 --prefix
```
- 측정: `bench.py`가 prefix 질의 p50/p95를 기록한다.

### 8.8 C. sqlite-vec 단독 — 재현 태그

- 다운로드 ID: `pip install sqlite-vec`
- 양자화: float32, INT8, bit (S5)
- 실행 명령:
```bash
timeout 300 python bench_vec.py --dim 768 --dtype float32
```
- 측정: `bench_vec.py`가 KNN p50/p95와 recall@10을 기록한다.

### 8.9 D. A+B+C + RRF — 재현 태그

- 다운로드 ID: `pip install sqlite-vec` (FTS5는 SQLite 내장)
- 양자화: float32 기본, INT8/bit는 coarse 단계
- 실행 명령:
```bash
timeout 300 python bench_hybrid.py --rrf-k 60 --depth 50
```
- 측정: `bench_hybrid.py`가 nDCG@10, p50/p95, 인덱스 크기를 기록한다.

### 8.10 E. 외부 ANN — 재현 태그

- 다운로드 ID: Qdrant/LanceDB/FAISS/pgvector 배포본 (예: `qdrant/qdrant` 컨테이너)
- 양자화: scalar quantization 및 binary quantization (INT8/bit)
- 실행 명령:
```bash
timeout 300 python bench_ann.py --backend qdrant --dims 768
```
- 측정: `bench_ann.py`가 ANN p95와 recall@10을 기록한다.

---

## 9. 미검증

아래는 이 리서치에서 확인하지 못한 항목이다. "측정했다"와 "추정했다"를 구분해 읽어야 한다.

1. **sqlite-vec 실제 질의 지연**: 확장이 설치되어 있지 않아 `vec0` KNN을 실행하지 못했다. 100k×768의 수십~수백 ms는 FLOP 기반 추정이다.
2. **sqlite-vec recall**: 골든셋이 없어 ANN/brute-force의 recall@10을 측정하지 않았다.
3. **실제 한국어 코퍼스**: 합성 40단어 문서를 사용했다. 뉴스·코드·대화체의 토큰 분포와 다르다.
4. **형태소 분석기**: Kiwi/MeCab-ko를 붙이지 않았다. 형태소 색인의 precision/recall 이득은 미검증이다.
5. **RRF의 한국어 효과**: trigram/unicode61/vector 단일 대비 RRF의 nDCG@10 개선을 측정하지 않았다. S6는 영어권 TREC/LETOR 결과다.
6. **ANN 대안**: Qdrant/LanceDB/FAISS/pgvector를 같은 코퍼스에서 비교하지 않았다.
7. **콜드 캐시·디스크 I/O**: 모든 측정은 in-process 웜 캐시다. 실제 첫 질의는 페이지 폴트·디스크 읽기로 더 느릴 수 있다.
8. **동시성**: 1 writer + N reader, `database is locked`, WAL checkpoint 비용을 측정하지 않았다.
9. **1M 규모**: 100k까지만 실측했다. 1M의 인덱스 크기·지연은 선형 외삽이다.
10. **임베딩 생성 비용**: 로컬/원격 임베딩 모델의 질의 지연·비용·차원 품질을 측정하지 않았다.
11. **Linux/macOS**: Windows 단일 환경이다. 파일 시스템·SQLite 빌드·CPU가 다르면 수치가 달라진다.
12. **FTS5 빌드 차이**: 이 PC의 CLI는 FTS5 미포함, Python은 포함이었다. 모든 배포 대상에서 `pragma compile_options`를 확인해야 한다.

---

## 10. 권장

### 권장 1 — 10k~100k 기본: D. A+B+C + RRF

- 구성: FTS5 trigram + FTS5 unicode61 prefix + sqlite-vec 768d float32 + RRF(k=60, depth=50). 100k에서는 int8 또는 bit coarse + float32 re-score, `cache_size` 64~256 MB를 검토한다.
- 규모별 근거: 10k는 trigram 10.24 MB, FTS p50 16 ms, 768d 벡터 30.72 MB로 작업 집합 42~44 MB. 100k는 trigram 78 MB, float32 벡터 307 MB로 합계 약 390 MB이고 공통어 p50 229 ms/p95 437 ms였다.
- 목표: 10k p95 100 ms 이하, 100k p95 200~300 ms, nDCG@10은 단일 검색기 대비 +5% 이상.
- 한국어: NFC 정규화를 쓰기·질의 양쪽에 강제하고, 2자 이하는 `fts_word` prefix, 3자 이상은 trigram+vector로 라우팅한다. `detail=full`을 쓰고 형태소 분석은 옵션으로 둔다.
- 100k에서 p95<100 ms가 제품 요구면 권장 2로 올린다.

### 권장 2 — 1M+ 또는 p95<100 ms: E. 외부 ANN

- 구성: Qdrant/LanceDB/FAISS/pgvector 같은 외부 ANN + SQLite는 원문·메타·lexical 보조.
- 근거: sqlite-vec은 brute-force라 `N×d`가 커지고, 단일 writer·백업·샤딩 요구가 생긴다.
- 목표: ANN p95, 샤딩, 백업·복구.

### 탈락 후보와 이유

- A. FTS5 trigram 단독: 1~2자 질의가 0건이고 trigram 인덱스가 unicode61보다 1.8배 커 단독 채택하지 않는다.
- B. FTS5 unicode61 + prefix 단독: 조사·복합명사 full token 불일치와 prefix 오탐 때문에 단독 채택하지 않는다.
- C. sqlite-vec 단독: ANN이 없고 pre-v1이라 의미 검색 단독으로는 제외한다.
- `detail=none`: 공간은 절반이지만 3자 초과 질의·phrase를 잃고 실측에서 더 느려 탈락시켰다.

### 신뢰도

- 신뢰도: 중간. 근거는 이 PC의 FTS5 실측(10k/100k)과 1차 출처 S1~S8이며, sqlite-vec의 실제 KNN 지연·recall과 실제 한국어 코퍼스는 미측정이다(§9). vector 지연과 RRF 품질 이득은 추정이므로, 도입 전 골든셋으로 nDCG@10과 p95를 재측정해야 한다.

### 10.3 벤치마크 계획

- **골든셋**: 한국어 질의 200개. 2자 60%, 3~5자 30%, 자연어 10%. 각 질의에 정답 청크 0~3등급 라벨. 실제 문서 1만~10만 청크.
- **지표**: Recall@10, MRR@10, nDCG@10, p50/p95/p99 지연, 인덱스 MB, RSS, 초당 색인 처리량.
- **비교군**: (a) trigram 단독, (b) unicode61 prefix 단독, (c) vector 단독, (d) trigram+vector, (e) trigram+word+vector(RRF), (f) e + cross-encoder re-rank.
- **절제 실험**: `detail=full` vs `none`, float32 vs int8 vs bit, depth 20/50/100, RRF k 10/60/100.
- **합격 기준(제안)**: 하이브리드가 최고 단일 검색기보다 nDCG@10 +5% 이상, 100k에서 p95 ≤300 ms(엄격 목표는 100 ms), 인덱스+벡터 ≤150 MB(int8 기준), 2자 질의 recall@10이 prefix 단독보다 나쁘지 않음, 전체 재색인 30분 이내.
- **운영 검증**: 콜드 스타트, 1 writer + 4 reader, WAL checkpoint, 백업/복구, sqlite-vec 업그레이드 롤백.

### 10.4 최종 판단

10k~100k 규모의 로컬 한국어 검색에는 **SQLite FTS5 trigram + unicode61 prefix + sqlite-vec + RRF**가 현실적인 기본값이다. 다만 이 구성은 "trigram만으로 한국어가 된다"는 주장이 아니라, trigram의 2자 한계를 prefix로 보완하고 vector로 의미를 더하는 **보완적 하이브리드**다. 100k에서 공통어 질의가 p95 437 ms까지 올라갔으므로, p95<100 ms가 제품 요구라면 sqlite-vec brute-force에 의존하지 말고 외부 ANN이나 메타데이터 사전 필터를 먼저 검토한다. sqlite-vec은 pre-v1이므로 버전을 고정하고, 검색 인터페이스를 추상화해 ANN 백엔드로 교체 가능하게 둔다.
