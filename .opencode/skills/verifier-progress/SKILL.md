---
name: verifier-progress
description: Use before planning or dispatching in any verifier-team-loop or Verifier-Sisyphus run. Defines the single progress record contract shared by both tracks.
license: MIT
compatibility: opencode claude-code codex
---

# Verifier Progress

The single progress record contract shared by both verifier tracks. Progress lives only in `todowrite`; it is never reused as verdict truth.

## 1. Create before dispatch.

- Lead: after verifier_loop_open returns run_id.
- V-S: after vs_plan is accepted, before vs_start.
- C 항목 형식: `[C1] <조건 원문>` (status pending).
- W 항목 형식: `[W1] <owner> — <관찰 가능한 검사>` (status pending). owner 는 `Verifier-Worker` 또는 `Verifier-Team-Member` 이고, 검사는 명령·경로·exit code 중 하나로 쓴다. 예: `[W2] Verifier-Worker — .opencode/state/x/02.md 가 174줄 이상`.
- `dispatch` 의 뜻: 트랙 (b)는 `vs_start` 호출, 트랙 (a)는 첫 `verifier_loop_begin_dispatch` 호출이다. 이 목록이 생기기 전에는 둘 다 부르지 않는다.

## 2. Update before every dispatch.

Mark the dispatched work item in_progress. Keep condition items pending.

## 3. Update after every event.

- Lead: after verifier_loop_wait / verifier_loop_next.
- V-S: after every vs_wait.
- PASS -> completed. FAIL -> pending, 이유를 항목 텍스트에 덧붙인다. blocked -> pending, 항목 텍스트 앞에 `(blocked) ` 를 붙인다. todowrite 의 상태 집합은 pending/in_progress/completed/cancelled 뿐이므로 `blocked` 라는 상태를 쓰지 않는다.

## 4. Keep the progress record separate from verdicts.

- 판정 진실과 진행 진실의 분리는 도입부 한 문장이 정본이다. 이 절은 진행 기록 유지 규칙만 두고, 보고 전 대조 절차는 §5 가 맡는다.
- Never clear the list while a condition is open.

## 5. Reconcile before the final report.

Every item terminal and matching the report. If not, do not report; fix or report the mismatch.

## 6. Handoff.

If the session has assistant turns from another agent before your first turn, create a takeover todo for the remaining work and state it in one line.

## 7. Fail closed.

If todowrite is unavailable or the list cannot be created, stop and report. Do not dispatch without a progress list.
