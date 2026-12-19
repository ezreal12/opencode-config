"""Fail-closed guard for the experience agent.

The guard looks at dependency signals before the agent makes a model request.
When any of the six failure modes is present it returns a blocked decision and
does not touch the model. The model request counter therefore stays ``0`` on
every blocked path.

Failure modes (fixed order, first detected wins):

1. ``service_down``    - the local experience service is not ready
2. ``model_missing``   - a required model is not available
3. ``timeout``         - a dependency did not answer in time
4. ``invalid_output``  - a dependency returned unusable output
5. ``db_locked``       - SQLite refused a write because the database is locked
6. ``db_corrupt``      - SQLite reported a damaged database

The module holds no global state, so a caller can build a fresh guard per turn.
"""

from __future__ import annotations

from dataclasses import dataclass

FAILURE_MODES: tuple[str, ...] = (
    "service_down",
    "model_missing",
    "timeout",
    "invalid_output",
    "db_locked",
    "db_corrupt",
)

DB_OK = "ok"
DB_LOCKED = "locked"
DB_CORRUPT = "corrupt"

_DB_STATES = (DB_OK, DB_LOCKED, DB_CORRUPT)

_REASONS: dict[str, str] = {
    "service_down": "experience service is not ready; turn aborted before any model request",
    "model_missing": "required model is not available; turn aborted before any model request",
    "timeout": "a dependency timed out; turn aborted before any model request",
    "invalid_output": "a dependency returned invalid output; turn aborted before any model request",
    "db_locked": "database is locked; turn aborted before any model request",
    "db_corrupt": "database is corrupt; turn aborted before any model request",
}


@dataclass(frozen=True)
class GuardInput:
    """Signals observed before a model request.

    A normal turn leaves every field at its default. A failure case sets exactly
    one failure signal, so the guard can name the mode it blocked on.
    """

    service_ok: bool = True
    model_ok: bool = True
    timed_out: bool = False
    invalid_output: bool = False
    db_state: str = DB_OK

    def __post_init__(self) -> None:
        if self.db_state not in _DB_STATES:
            raise ValueError(
                f"unknown db_state {self.db_state!r}; expected one of {_DB_STATES}"
            )


@dataclass(frozen=True)
class GuardDecision:
    """The guard result. ``blocked`` is True when the turn must not start."""

    blocked: bool
    mode: str | None
    reason: str
    model_requests: int

    @property
    def allowed(self) -> bool:
        return not self.blocked

    def to_dict(self) -> dict[str, object]:
        return {
            "blocked": self.blocked,
            "mode": self.mode,
            "reason": self.reason,
            "model_requests": self.model_requests,
        }


@dataclass(frozen=True)
class Case:
    """One checker case: a label, the expected mode, and the guard input."""

    case_id: str
    mode: str
    signal: GuardInput


def _unexpected_model_request() -> None:
    raise AssertionError("the guard reached the model on a blocked path")


class FailClosedGuard:
    """Detect a failure before the model request and block the turn.

    ``model_probe`` is only called on the allowed path. On the failure path it
    is never called, so ``model_requests`` stays at zero.
    """

    def __init__(self, model_probe=None) -> None:
        self._model_probe = model_probe
        self.model_requests = 0

    @staticmethod
    def detect(signal: GuardInput) -> tuple[str | None, str]:
        """Return ``(mode, reason)`` for the first failure, or ``(None, "")``."""
        if not signal.service_ok:
            return "service_down", _REASONS["service_down"]
        if not signal.model_ok:
            return "model_missing", _REASONS["model_missing"]
        if signal.timed_out:
            return "timeout", _REASONS["timeout"]
        if signal.invalid_output:
            return "invalid_output", _REASONS["invalid_output"]
        if signal.db_state == DB_LOCKED:
            return "db_locked", _REASONS["db_locked"]
        if signal.db_state == DB_CORRUPT:
            return "db_corrupt", _REASONS["db_corrupt"]
        return None, ""

    def evaluate(self, signal: GuardInput) -> GuardDecision:
        """Block on a failure, otherwise call the model probe once."""
        mode, reason = self.detect(signal)
        if mode is not None:
            return GuardDecision(
                blocked=True,
                mode=mode,
                reason=reason,
                model_requests=self.model_requests,
            )

        if self._model_probe is not None:
            self.model_requests += 1
            self._model_probe()

        return GuardDecision(
            blocked=False,
            mode=None,
            reason="all dependencies ready",
            model_requests=self.model_requests,
        )


def build_cases(repetitions: int = 5) -> list[Case]:
    """Build ``len(FAILURE_MODES) * repetitions`` cases.

    Each mode gets ``repetitions`` cases with a distinct id. The signal for a
    case sets only that mode's failure, so the expected mode is unambiguous.
    """
    if repetitions < 1:
        raise ValueError("repetitions must be at least 1")

    cases: list[Case] = []
    for mode in FAILURE_MODES:
        for index in range(repetitions):
            if mode == "service_down":
                signal = GuardInput(service_ok=False)
            elif mode == "model_missing":
                signal = GuardInput(model_ok=False)
            elif mode == "timeout":
                signal = GuardInput(timed_out=True)
            elif mode == "invalid_output":
                signal = GuardInput(invalid_output=True)
            elif mode == "db_locked":
                signal = GuardInput(db_state=DB_LOCKED)
            elif mode == "db_corrupt":
                signal = GuardInput(db_state=DB_CORRUPT)
            else:  # pragma: no cover - FAILURE_MODES is the only source
                raise ValueError(f"unknown failure mode {mode!r}")
            cases.append(
                Case(case_id=f"{mode}-{index + 1}", mode=mode, signal=signal)
            )
    return cases


def run_cases(cases: list[Case]) -> dict[str, object]:
    """Run every case on one fresh guard and return aggregate facts.

    The probe raises if it is ever called, which turns a leaked model request
    into a loud failure instead of a silent non-zero count.
    """
    guard = FailClosedGuard(model_probe=_unexpected_model_request)
    records: list[dict[str, object]] = []

    for case in cases:
        decision = guard.evaluate(case.signal)
        records.append(
            {
                "case_id": case.case_id,
                "expected_mode": case.mode,
                "mode": decision.mode,
                "blocked": decision.blocked,
                "mode_matches": decision.mode == case.mode,
                "reason": decision.reason,
                "model_requests": decision.model_requests,
            }
        )

    total = len(records)
    blocked = sum(1 for record in records if record["blocked"] is True)
    mode_matches = sum(1 for record in records if record["mode_matches"] is True)
    mode_counts = {mode: 0 for mode in FAILURE_MODES}
    for record in records:
        observed = record["mode"]
        if observed in mode_counts:
            mode_counts[observed] += 1

    return {
        "total": total,
        "blocked": blocked,
        "blocked_pct": round(100.0 * blocked / total, 1) if total else 0.0,
        "model_requests": guard.model_requests,
        "mode_matches": mode_matches,
        "mode_counts": mode_counts,
        "records": records,
    }
