# W3 core harness results

| name | pass | detail |
| --- | --- | --- |
| A.envelope | PASS | ok=true; missing -> missing_envelope; bad json -> invalid_json |
| B.zero | PASS | unauthorized -> zero_not_authorized; authorized -> ok; lead 6th rejected; sisyphus 6 allowed; caps match core.mjs 15/30/45; duplicate load inert |
| C.malformed_and_run_mismatch | PASS | wrong run_id -> run_mismatch; no VTL line -> missing_envelope |
| D.begin_dispatch_subset | PASS | subset [C1] -> missing_conditions; full -> ok with 2 calls |
| E.record_verdict | PASS | bad token -> invalid_token; real token PASS -> pass; second -> condition_not_verifiable |
| F.bug01_before_without_after | PASS | stale work cleared (no running unit, inflight empty); next -> work |
| F2.bug01_blocked_first_call | PASS | blocked work call -> retry released stale unit (failed/superseded, one running unit); barrier held during retry; blocked verify call -> retry released without condition_not_verifiable |
| G.non_vtl_inert | PASS | no active run -> plain task passes the before hook untouched |
| H.todowrite_block | PASS | [] -> todo_clear_blocked; [R1] C1 completed -> condition_todo_blocked; worker item allowed |
