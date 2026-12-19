# exp_agent — 경험 기반 에이전트 시스템

이 디렉터리는 경험 기반 에이전트 시스템의 사용 설명서다. 설계와 측정 결과는 [최종 설계 문서](../2026-12-02-experience-driven-agent-system.md), 운영 절차는 [운영 문서](../2026-12-02-experience-driven-agent-system-ops.md)에 있다.

이 에이전트(`exp-system-agent`)는 `Verifier-Sisyphus`를 복제한 primary 에이전트다. `vs_*` 도구와 오케스트레이션은 그대로 보존하고, `exp_learn` 도구와 경험 지침만 추가한다.

## Agent list

| Agent | Mode | File | Purpose |
|---|---|---|---|
| `exp-system-agent` | `primary` | `.opencode/agents/exp-system-agent.md` | Verifier-Sisyphus 복제. `vs_*` 전부 보존 + `exp_learn` 추가. 완료 보고 전에 경험을 한 번 기록한다. |
| `Verifier-Sisyphus` | `primary` | `.opencode/agents/Verifier-Sisyphus.md` | 원본 검증 오케스트레이터. 경험 기록이 없다. |

`exp-system-agent`의 tools/permission은 `vs_*` 를 전부 허용하고(`"vs_*": true`, `vs_*: allow`), `exp_learn` 을 추가로 허용한다(`exp_learn: true`, `exp_learn: allow`). `edit`/`write`/`task`/`call_omo_agent` 는 계속 거부한다. 리드는 파일을 쓰지 않는다.

## vs tools

`exp-system-agent`는 다음 `vs_*` 도구를 모두 보존한다.

| Tool | Role |
|---|---|
| `vs_plan` | 계획을 검증하고 `plan_id` 를 받는다. |
| `vs_start` | `plan_id` 로 Run 을 시작한다. |
| `vs_wait` | 사건을 기다린다. 폴링하지 않는다. |
| `vs_control` | 자식에게 note/redirect/stop/answer/ask/pause/resume/budget/retry/cancel 을 보낸다. |
| `vs_view` | 하위 트리·상태·보고서를 본다. |
| `vs_report` | 부모에게 done/failed/blocked/conflict/reply/progress/message 를 보고한다. |
| `vs_ask` | 부모에게 질문하고 답을 기다린다. |

## vs_plan smoke

이 스모크는 `vs_plan` 만 호출한다. 계획이 수락되는지만 확인하고 실제 실행은 하지 않는다. 사소한 task 두 개(`w1`, `w2`)를 넣고 `vs_start` 는 호출하지 않는다.

```text
vs_plan(
  plan={
    "objective": "smoke: validate a two-task plan without running it",
    "max_concurrent": 2,
    "tasks": [
      {
        "id": "w1",
        "title": "echo one",
        "agent": "Verifier-Worker",
        "profile": "write",
        "write_scope": [".opencode/state/exp-smoke/one.txt"],
        "prompt": "Create one.txt containing the word one.",
        "done_when": "one.txt exists"
      },
      {
        "id": "w2",
        "title": "echo two",
        "agent": "Verifier-Worker",
        "profile": "write",
        "write_scope": [".opencode/state/exp-smoke/two.txt"],
        "prompt": "Create two.txt containing the word two.",
        "done_when": "two.txt exists"
      }
    ]
  }
)
```

`vs_start` 를 호출하지 않는다. 이 스모크의 목적은 계획 검증뿐이다. 실행이 필요하면 별도 Run 에서 `vs_start` 를 호출한다.

## Docs

- 최종 설계: [`docs/2026-12-02-experience-driven-agent-system.md`](../2026-12-02-experience-driven-agent-system.md)
- 운영 문서: [`docs/2026-12-02-experience-driven-agent-system-ops.md`](../2026-12-02-experience-driven-agent-system-ops.md)
- 모델 선정 ADR: [`docs/2026-12-02-model-selection-adr.md`](../2026-12-02-model-selection-adr.md)
- 에이전트 파일: [`.opencode/agents/exp-system-agent.md`](../../.opencode/agents/exp-system-agent.md)
- 이 README: [`docs/exp_agent/README.md`](README.md)
