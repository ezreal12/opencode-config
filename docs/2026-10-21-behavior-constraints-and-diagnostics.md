# Behavior Constraints Plugin 및 환경 진단 도구 — 상세 보관 문서

AGENTS.md §9 (Behavior Constraints Plugin) 와 §12 (환경 진단 도구) 의 전문 내용을 보관한다. AGENTS.md 는 압축된 stub 만 유지하고, 상세 판독은 이 문서를 참조한다.

## 9. Behavior Constraints Plugin (2026-09-19 추가)

omO 외에 **LLM 6가지 행동 문제 강제 제약** plugin이 통합되어 있음:

- **Outlines** (`src/constraints/outlines_layer.py`, `.opencode/plugins/outlines-tools.js`) — Pain Point 1/2/3 (과잉 사고, 어려운 단어, 장황)
- **Instructor** (`src/constraints/instructor_layer.py`, `.opencode/plugins/instructor-tools.js`) — Pain Point 4 ("정리해달라" 과잉)
- **Guardrails** (`src/constraints/guardrails_layer.py`, `.opencode/plugins/guardrails-validator.js`) — Pain Point 2 (어려운 단어) — regex 후처리 거부
- **Sycophancy Defense** (`src/constraints/sycophancy_defense.py`, `.opencode/plugins/sycophancy-defense.js`) — Pain Point 6 (아부형 응답) — 입력 변환 + 3연속 동의 시 회로 차단
- **OpenCode permission** (`opencode.jsonc`) — Pain Point 5 (scope creep) — bash 정책

### 자동 적용 메커니즘

| Plugin | Hook | 자동 적용? |
|---|---|---|
| Guardrails | `tool.execute.after` | ✅ 모든 tool 출력에 자동 |
| Sycophancy Defense | `message.part.updated` | ✅ 모든 user/assistant 메시지에 자동 |
| Outlines/Instructor | (tool 등록) | ⚠️ LLM이 tool 호출 시에만 적용 |

### 디렉토리 구조 (업데이트)

```
opencode-config/
├── opencode.jsonc             ← provider + permission + 5개 plugin 등록 (omO + 우리 4개)
├── AGENTS.md                  ← 이 파일
├── README.md                  ← 메인 가이드
├── .gitignore                 ← __pycache__ 추가
├── src/
│   └── constraints/           ← Python 통합 (4 modules + __init__.py)
├── tests/                     ← pytest 25 tests
├── pytest.ini
├── .opencode/
│   ├── skills/                ← 4 SKILL.md (기존, 변경 없음)
│   ├── agents/                ← 2 subagent .md (기존, 변경 없음)
│   ├── commands/              ← 1 slash command (기존, 변경 없음)
│   ├── plugins/               ← 4 production plugin + .test/ (신규)
│   │   └── .test/
│   ├── instructions/          ← sycophancy-prevention.md (신규)
│   └── state/                 ← runtime state (gitignored)
├── .omo/                      ← oh-my-openagent config
└── scripts/                   ← install-omo.ps1 등
```

### 배포 시 (다른 PC) 추가 작업

`scripts/install-omo.ps1`은 Python 의존성을 자동 설치하지 않음. 수동:

```powershell
pip install outlines==1.3.3 instructor==1.17.0 guardrails-ai==0.11.0 pydantic==2.13.5
```

### 검증

```powershell
python -m pytest tests/ -v       # 25/25 PASS
node .opencode/plugins/.test/_smoke.js  # 5/5 OK
node .opencode/plugins/.test/_e2e.js    # 6/6 PASS
node .opencode/plugins/.test/_e2e.js    # 6/6 PASS
opencode debug config              # 5 plugin_origins 표시
```

---

## 12. 환경 진단 도구 (2026-09-21 추가)

LLM이 환경 진단 시 700줄 `opencode debug config` 출력을 직접 읽고 잘못 판단하는 사례를 차단하기 위해 구조화된 진단 도구를 제공한다. **세션 시작 시 prompt에 자동 inject 안 함** — 진단 작업이 명시적으로 트리거될 때만 사용한다.

| 도구 | 용도 |
|---|---|
| `scripts/diagnose-opencode-env.ps1` | 환경의 ~10개 핵심 사실을 JSON으로 추출. 실행 한 번에 100줄 이내 결과. 진단 시점의 실제 snapshot |
| `scripts/compare-diagnosis.ps1` | 두 snapshot diff. 환경 변화 vs LLM의 자기 추론 변화를 강제 명시화 |

**왜 instruction을 prompt에 추가하지 않았는가**: 이 도구는 진단 작업에만 쓰이고 일반 작업에는 무관하다. 매 prompt inject 시 작은 비용이긴 하지만 `AGENTS.md` 한도 (500줄) 보호와 token 비용 고려해서 **문서/README에서만 안내**한다.

**사용 시점**:
- LLM이 "team_* tool이 안 보임" / "plugin 안 됨" 류 진단을 잘못 보고할 때
- 환경 변경 전/후 회귀 검증
- 다른 PC에서 동일 환경 증명

**회귀 방지 워크플로우**:
1. 진단 작업 시작 시 `.opencode/state/diagnosis/latest.json` 존재 여부 확인
2. 존재하면 새 결과와 비교 (compare-diagnosis.ps1)
3. 새 진단이 이전과 다르면 환경이 실제로 변화한 것 — 명시적 인용
4. 새 진단이 이전과 같은데 결론만 다르면 추론 오류 가능성 — 의심 후 재검증

상세 schema: `.opencode/state/diagnosis/README.md`.
