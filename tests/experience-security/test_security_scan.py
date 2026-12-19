"""Tests for the experience security scan (w09).

These tests prove three things:

1. the default scan of code, artifacts, audit, and DB dumps finds zero
   high-confidence secrets;
2. the scanner actually detects a provider-shaped token (so a zero result is
   not a broken matcher);
3. the audit sink stores no raw query and no full prompt by default, and the
   plugin source keeps the raw fields behind an explicit opt-in.
"""

from __future__ import annotations

import json

import security_scan


def test_repo_scan_has_zero_high_confidence_secrets() -> None:
    summary = security_scan.scan_repo()
    assert summary["high_confidence_secret_count"] == 0, summary["findings"]
    assert summary["ok"] is True, summary
    assert summary["files_scanned"] > 0
    assert summary["db_dumps_scanned"] >= 1, "the legacy DB dump must be scanned"
    assert summary["io_errors"] == []


def test_scanner_detects_a_provider_shaped_token(tmp_path) -> None:
    # Build the token at runtime so this test file never contains a literal.
    fake_aws_key = "AKIA" + "Q" * 16
    target = tmp_path / "leak.txt"
    target.write_text(f"before {fake_aws_key} after\n", encoding="utf-8")

    findings = security_scan.scan_file(target, root=tmp_path)

    assert len(findings) == 1
    assert findings[0]["pattern"] == "aws_access_key_id"
    assert findings[0]["line"] == 1
    serialized = json.dumps(findings)
    assert fake_aws_key not in serialized, "a finding must not carry the secret value"


def test_audit_stores_no_raw_query_or_prompt_by_default() -> None:
    audit = security_scan.audit_default_check()
    assert audit["ok"] is True, audit
    assert audit["raw_included_true"] == 0, audit
    assert audit["forbidden_keys_present"] == [], audit
    assert audit["records"] >= 1, "expected at least one real audit record"


def test_plugin_source_gates_raw_fields_behind_opt_in() -> None:
    static = security_scan.static_audit_default_check()
    assert static["ok"] is True, static
    assert static["default_audit_raw_false"] is True, static
    assert static["raw_fields_gated"] is True, static
