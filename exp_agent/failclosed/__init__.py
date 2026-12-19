"""Fail-closed guard for the experience agent.

The package exposes :class:`FailClosedGuard`, which returns a blocked decision
before any model request when a dependency is not ready.
"""

from .guard import (
    FAILURE_MODES,
    Case,
    FailClosedGuard,
    GuardDecision,
    GuardInput,
    build_cases,
    run_cases,
)

__all__ = [
    "FAILURE_MODES",
    "Case",
    "FailClosedGuard",
    "GuardDecision",
    "GuardInput",
    "build_cases",
    "run_cases",
]
