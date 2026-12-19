# 03. 환경 진단 도구

> AGENTS.md §12 에서 분리 (2026-11-07). 섹션 번호를 유지했다.

## 12. 환경 진단 도구 (2026-09-21 추가)

| 도구 | 용도 |
|---|---|
| `scripts/diagnose-opencode-env.ps1` | 환경의 ~10개 핵심 사실을 JSON으로 추출. 실행 한 번에 100줄 이내 결과. 진단 시점의 실제 snapshot |
| `scripts/compare-diagnosis.ps1` | 두 snapshot diff. 환경 변화 vs LLM의 자기 추론 변화를 강제 명시화 |

**사용 시점**: "team_* tool이 안 보임" / "plugin 안 됨" 류 오진단, 환경 변경 전/후 회귀 검증, 다른 PC 동일 환경 증명. **세션 시작 시 prompt에 자동 inject 안 함** — 진단 작업이 명시적으로 트리거될 때만 사용한다 (LLM 이 700줄 `opencode debug config` 출력을 직접 읽고 잘못 판단하는 사례 차단 목적).

**왜 instruction을 prompt에 추가하지 않았는가**: 진단 작업이 명시적으로 트리거될 때만 쓰는 도구라 일반 작업과 무관. `AGENTS.md` 한도 (500줄 → 2026-11-07 이후 180줄) 보호와 token 비용 고려해 **문서/README에서만 안내**한다.

**회귀 방지 워크플로우**: 1) `.opencode/state/diagnosis/latest.json` 존재 여부 확인 2) 존재하면 새 결과와 비교 (compare-diagnosis.ps1) 3) 새 진단이 이전과 다르면 환경이 실제로 변화한 것 — 명시적 인용 4) 새 진단이 이전과 같은데 결론만 다르면 추론 오류 가능성 — 의심 후 재검증

> 추가 이력: `docs/2026-10-21-behavior-constraints-and-diagnostics.md`
