# IMPL-STATUS-FIX8-D12

Files changed: e2e/drivers/d1.mjs, e2e/drivers/d2.mjs (nothing else). Unit tests: `node --test "test/*.test.mjs"` 1399/1399 pass.

Evidence: `e2e-out/fix8/d1` (140/140 checks, 24 steps, exit 0; was 96 checks) and `e2e-out/fix8/d2` (153/154 checks, 21 steps; was 103 checks). The one D2 failure is a real plugin gap kept honest (K10, see below). Logs: `e2e-out/fix8/d1.log`, `d2.log`.

## D1 (new steps, tag = checklist item)
| step | item | result / evidence |
|---|---|---|
| N4: ask returns cseq; reply(reply_to=cseq) pairs, wakes at once, body byte-for-byte; wrong / second / foreign reply_to = [no_pending_ask]; ask nobody answers = ask_unanswered | N4 | PASS (17 checks). Journal: attempt.report reply_to=cseq and signal reply reply_to=cseq (pairing is in the journal; the structured event handed to ps_wait has no reply_to field); wake < 3.5 s; refused replies left no journal record; ask_unanswered signal seq 696 (immediate, wake=true) 5.0 s after the ask, once. |
| K8 unreachable | K8 | PASS (8). Resume text swallowed: 5 sends with 5 new messageIDs, gaps 3/6/12/12 s, control.unreachable seq 749 (tries 5, purpose resume), no control.seen, control_unseen seq 750 (cls info, wake false) rides along with a timed-out wait. |
| K8 control_unseen | K8 | PASS (7). Note to an idle child whose prompt is swallowed: control_unseen seq 785 after 4 s (info, once, no invented control.seen). A prompt that throws: note answers delivered=queued + warning=prompt_failed, control_unseen seq 790 still follows. |
| S5 | S5 | PASS (12). pause/resume/stop with text SECRET-CALLER-TEXT through O -> A -> g1,g2: cascade records via=cascade with text "" (resume) or the fixed stop sentence; g1/g2 sessions (DB), prompt log and every journal record to/about them contain no SECRET; g1/g2 got the fixed resume phrase; the SECRET is on record only for A (its own control.queued rows). |

Notes: LIMITS gained `ask_timeout: 5000` (static, so the checker K3b rule sees the real limit). `control_unseen_after` is changed at run time with env.setLimits for the K8 step only and restored.
Not proven: a REALLY deleted session (checker I6/I17 flag it, see IMPL-QUESTIONS-FIX8-D12.md 2, 3); ask_unanswered when the child ends (the plugin has none, question 5).

## D2 (new / changed)
| step | item | result / evidence |
|---|---|---|
| K11 (existing step, 3 checks added; env.probes() now installed first in the driver) | K11 | PASS. Toast "부모가 이 세션을 일시정지했다" variant warning (probe-toasts.jsonl), pause_leak signal class info, abort_requested reason=pause_leak after the leak record. |
| K4a: paused inside ps_wait/ps_ask, resume text names tool, held note+ask in order, from/to + seen | K4a | PASS (13). ps_wait -> `reason=paused`, ps_ask -> "일시정지됨"; pause_requested tool bash (A) / grep (g1) / none (g2); resume prompts in the same sessions ("중단된 도구는 bash였다", "...grep였다", "도구 실행 중이 아니었다"), held note before held ask in g1's resume message; control.queued resume from O to each child (cascade below A); control.seen how=assistant_step for all three and for both held cseqs; no new attempt.started. |
| K10: [still_paused] | K10 | 12 PASS, 1 honest FAIL. Descendant owner A resumes g1 while O's pause holds it: tool `[still_paused]`, core ok=false remaining=1, holder not named, control.rejected still_paused (seq 903, 910); A's own entry removed alone (one pause_removed), then O's resume releases, A's later resume = `[not_paused]` (seq 929). FAIL: the ps_control text does not carry the count (tools.mjs errorLine drops `remaining`; design 5.24.12 item 8). |
| K14 race: first prompt already out when the pause arrives | K14 | PASS (7). The first prompts are held on the server side while the core has journaled `sent`; pause aborts the idle sessions; after release the server starts the turn, the first busy gives pause_leak (seq 968, 973) and abort_requested reason=pause_leak within 10 s; both sessions idle again. The real server emits an idle event after aborting an idle session, so the plugin's B6 rule works with a real server. |
| K3b provider-error resend | K3b | PASS (6). The plugin HAS this clock (core.mjs timers `retry:<att>`, fireTimers shifts `due` while paused). APIError event (errored_retry_delay set to 5 s): no attempt.retried and no resend prompt during an 11 s pause; resend (seq 1021) after the resume, 1.5-9 s later. |
| K12 restart: held messages + marks + interrupted | K12 | PASS (9). A second supervisor built from the same journal (journal port = sink, prompt port = recorder, createSession blocked): only B (no pause mark) becomes interrupted; A, g1, g2 stay refused; resume ok (3 nodes); resume text names edit / grep restored from pause_requested; g1's held note+ask re-delivered in cseq order, g2's note too. Honest limit: the real journal and the real sessions are not touched, so this proves the plugin's recover/resume code on the real journal, not a restart of the server process. |

D2 step order: the new steps run after K3b (the old ones are unchanged); K12 restart is last (recover marks unmarked attempts interrupted in its own state).

## Defects / observations
- tools.mjs:~159 (`errorLine`), tools.mjs:68: `[still_paused]` text has no count (K10 failure above).
- core.mjs:1623: resume entry of a deleted session dropped without a signal (observation).
- core.mjs:2117-2121: no ask_unanswered when the child ends with an open ask (observation).
- Checker issues: IMPL-QUESTIONS-FIX8-D12.md items 1-2.
