"""Decision adapter package for the experience agent.

The selection path must be replaceable and must not call a language model.
See :mod:`exp_agent.decision.adapter` for the concrete adapter and the
``choice`` / ``score`` / ``abstain`` contract (ADR-2026-12-02 Q6).
"""

from exp_agent.decision.adapter import (  # noqa: F401
    DEFAULT_THRESHOLD,
    LLM_CALLS,
    Decision,
    DecisionAdapter,
    LexicalDecisionAdapter,
    abstain,
    choice,
    llm_calls,
    reset_llm_calls,
    score,
)

__all__ = [
    "DEFAULT_THRESHOLD",
    "LLM_CALLS",
    "Decision",
    "DecisionAdapter",
    "LexicalDecisionAdapter",
    "abstain",
    "choice",
    "llm_calls",
    "reset_llm_calls",
    "score",
]
