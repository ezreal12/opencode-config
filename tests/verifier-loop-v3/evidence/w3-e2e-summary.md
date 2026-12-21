# W3 E2E harness results

| name | pass | detail |
| --- | --- | --- |
| E1.n2_pass_apply_report | PASS | 2 pass -> report(can_report=true, complete=false, phase=apply) -> apply -> report(complete=true, done); ledger applied=true |
| E2.fail_then_full_reverify | PASS | FAIL round1 -> next work, round=2; both tokens changed; full re-verify PASS; prior_verdict C1=PASS C2=FAIL; apply+report complete |
| E3.zero_conditions | PASS | VERIFICATION: skipped - zero conditions, no verifier run, report complete=true |
| E4.work_barrier | PASS | running work -> begin_dispatch rejected with wrong_phase; batch stayed null |
| E5.one_verify_task_per_condition | PASS | second verify for same condition -> condition_not_verifiable; condition outside batch -> not_in_batch |
| E6.apply_gate | PASS | premature apply -> work_wrong_phase; applied stayed false |
| E7.idle_injection | PASS | idle -> NEXT: verify, no PHASE/CONDITION/VERDICT markers; applied idle -> no new injection |
| E8.report_gate | PASS | pre-apply can_report=true/complete=false; missing checklist -> can_report=false lists C1; restore -> apply -> complete=true/done |
