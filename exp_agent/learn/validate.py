"""Validation and persistence for ``exp_learn`` payloads.

Design source: docs/2026-12-02-experience-driven-agent-system.md sections 5.3
and 7 (experience record fields, action_id, incomplete/quarantined rows).

Contract
--------
* ``trigger`` is required. A payload without it is rejected.
* ``action_id`` is the fixed action identifier.
  - missing / null / blank  -> accepted but stored as ``incomplete`` (never
    injected until a person or a later turn fills the action).
  - present but invalid     -> rejected (nothing is written).
  - present and valid       -> accepted with status ``candidate``.
* ``domain`` and ``tags`` are normalized to lists of strings.
* ``confidence`` must be a number in ``[0, 1]``.

``handle_learn_post`` models the service's ``POST /learn`` response without
binding a web framework. It returns ``{"status": <http code>, "body": {...}}``
so the real HTTP handler and the checker share one code path.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from typing import Any

from exp_agent.repo import store as repo

LEARN_FIELDS: tuple[str, ...] = (
    "trigger",
    "mistake",
    "action_id",
    "action_text",
    "evidence",
    "domain",
    "tags",
    "confidence",
)

LEARN_PATH = "/learn"

STATUS_CANDIDATE = "candidate"
STATUS_INCOMPLETE = "incomplete"
STATUS_QUARANTINED = "quarantined"
INCOMPLETE_STATUSES = (STATUS_INCOMPLETE, STATUS_QUARANTINED)

# Fixed action ids are short machine identifiers, not sentences.
_ACTION_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")


class LearnError(ValueError):
    """Raised for a malformed payload that cannot be classified."""


@dataclass(frozen=True)
class LearnValidation:
    accepted: bool
    status: str
    reason: str
    errors: tuple[str, ...] = ()
    normalized: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class LearnRecordResult:
    validation: LearnValidation
    inserted: repo.InsertResult | None


def validate_action_id(value: Any) -> tuple[bool, str]:
    """Return ``(ok, reason)`` for an ``action_id`` value.

    Only a non-empty string matching ``_ACTION_ID`` is valid. Any other type is
    invalid; callers decide that a *missing* value means incomplete, not
    invalid.
    """
    if not isinstance(value, str):
        return False, "invalid_action_id"
    if not _ACTION_ID.fullmatch(value):
        return False, "invalid_action_id"
    return True, ""


def _is_missing(value: Any) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def _normalize_list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value] if value.strip() else []
    if isinstance(value, (list, tuple, set)):
        return [str(item) for item in value if str(item).strip()]
    return [str(value)]


def _normalize_confidence(value: Any) -> tuple[float, str]:
    if value is None:
        return 0.0, ""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0, "invalid_confidence"
    number = float(value)
    if number < 0.0 or number > 1.0:
        return 0.0, "invalid_confidence"
    return number, ""


def _reject(reason: str, error: str = "") -> LearnValidation:
    return LearnValidation(
        accepted=False,
        status="rejected",
        reason=reason,
        errors=(error or reason,),
    )


def validate_payload(payload: Any) -> LearnValidation:
    """Classify one ``exp_learn`` payload.

    Returns an accepted candidate, an accepted incomplete record, or a rejected
    payload. It does not write anything.
    """
    if not isinstance(payload, dict):
        return _reject("invalid_payload", "payload must be an object")

    trigger = payload.get("trigger")
    if not isinstance(trigger, str) or not trigger.strip():
        return _reject("missing_trigger", "trigger must be a non-empty string")

    action_id = payload.get("action_id")
    if _is_missing(action_id):
        action_id = None
        status = STATUS_INCOMPLETE
    else:
        ok, reason = validate_action_id(action_id)
        if not ok:
            return _reject(reason, f"action_id {action_id!r} is not a valid fixed action id")
        status = STATUS_CANDIDATE

    confidence, confidence_error = _normalize_confidence(payload.get("confidence"))
    if confidence_error:
        return _reject(confidence_error, "confidence must be a number in [0, 1]")

    normalized = {
        "trigger": trigger.strip(),
        "mistake": str(payload.get("mistake", "")),
        "action_id": action_id.strip() if isinstance(action_id, str) else None,
        "action_text": str(payload.get("action_text", "")),
        "evidence": str(payload.get("evidence", "")),
        "domain": _normalize_list(payload.get("domain")),
        "tags": _normalize_list(payload.get("tags")),
        "confidence": confidence,
    }
    return LearnValidation(
        accepted=True,
        status=status,
        reason="",
        normalized=normalized,
    )


def persist(
    store: repo.ExperienceStore,
    payload: Any,
    *,
    now: int | None = None,
    project_key: str | None = None,
    source: str = "agent",
    merge: bool = True,
) -> LearnRecordResult:
    """Validate ``payload`` and, when accepted, write one experience row."""
    validation = validate_payload(payload)
    if not validation.accepted:
        return LearnRecordResult(validation=validation, inserted=None)

    data = validation.normalized
    created_at = int(time.time()) if now is None else int(now)
    try:
        inserted = store.insert(
            trigger=data["trigger"],
            mistake=data["mistake"],
            action_id=data["action_id"],
            action_text=data["action_text"],
            evidence=data["evidence"],
            domain=data["domain"],
            tags=data["tags"],
            confidence=data["confidence"],
            status=validation.status,
            project_key=project_key,
            source=source,
            created_at=created_at,
            merge=merge and data["action_id"] is not None,
        )
    except repo.StoreError as exc:
        rejected = LearnValidation(
            accepted=False,
            status="rejected",
            reason="store_error",
            errors=(str(exc),),
            normalized=data,
        )
        return LearnRecordResult(validation=rejected, inserted=None)

    return LearnRecordResult(validation=validation, inserted=inserted)


def handle_learn_post(
    store: repo.ExperienceStore,
    payload: Any,
    *,
    now: int | None = None,
    project_key: str | None = None,
) -> dict[str, Any]:
    """Model the service ``POST /learn`` response.

    201 -> a complete candidate was saved.
    202 -> accepted but incomplete/quarantined (stored, not injectable).
    400 -> rejected; nothing written.
    """
    result = persist(store, payload, now=now, project_key=project_key)
    validation = result.validation

    if not validation.accepted:
        return {
            "status": 400,
            "body": {
                "ok": False,
                "status": validation.status,
                "reason": validation.reason,
                "errors": list(validation.errors),
            },
        }

    inserted = result.inserted
    if inserted is None:  # defensive: accepted must have a row
        return {
            "status": 500,
            "body": {"ok": False, "status": validation.status, "reason": "store_error"},
        }

    http_status = 201 if validation.status == STATUS_CANDIDATE else 202
    return {
        "status": http_status,
        "body": {
            "ok": True,
            "id": inserted.id,
            "status": validation.status,
            "action_id": validation.normalized["action_id"],
            "merged": inserted.merged,
        },
    }
