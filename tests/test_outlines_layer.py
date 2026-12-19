"""
Outlines Layer 테스트 (강도 A 검증)

Pain Point 1, 2, 3 검증
"""
import pytest
from src.constraints.outlines_layer import (
    SummarySchema,
    PlainLanguageSchema,
    ReasoningTraceSchema,
)


def test_summary_schema_bullets_limit():
    """Summary schema가 bullets 3-5개로 강제하는지 확인."""
    # 5개 이하만 허용
    summary = SummarySchema(
        title="테스트 요약",
        bullets=["첫 번째", "두 번째", "세 번째"],
    )
    assert len(summary.bullets) == 3

    # 5개도 OK
    summary_5 = SummarySchema(
        title="테스트 요약",
        bullets=["a", "b", "c", "d", "e"],
    )
    assert len(summary_5.bullets) == 5


def test_summary_schema_rejects_too_few_bullets():
    """1-2개 bullets는 거부되어야 함."""
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        SummarySchema(
            title="테스트",
            bullets=["only one"],
        )


def test_summary_schema_rejects_too_many_bullets():
    """6개 이상 bullets는 거부되어야 함."""
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        SummarySchema(
            title="테스트",
            bullets=["a", "b", "c", "d", "e", "f"],
        )


def test_plain_language_schema_complexity_enum():
    """complexity_level이 enum으로 제한되는지 확인."""
    pl = PlainLanguageSchema(
        complexity_level="simple",
        requires_clarification=False,
    )
    assert pl.complexity_level == "simple"

    # 다른 값도 허용
    for level in ["simple", "medium", "complex"]:
        pl = PlainLanguageSchema(
            complexity_level=level,
            requires_clarification=False,
        )
        assert pl.complexity_level == level


def test_reasoning_schema_step_limit():
    """추론 단계가 3 이하로 강제되는지 확인."""
    rt = ReasoningTraceSchema(
        steps=["step 1", "step 2", "step 3"],
        conclusion="conclusion",
    )
    assert len(rt.steps) == 3

    # 4단계는 거부
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        ReasoningTraceSchema(
            steps=["s1", "s2", "s3", "s4"],
            conclusion="c",
        )


def test_reasoning_schema_conclusion_max_length():
    """conclusion이 500자 이하로 강제되는지 확인."""
    from pydantic import ValidationError

    # 500자 이하는 OK
    rt = ReasoningTraceSchema(
        steps=["s1"],
        conclusion="x" * 500,
    )
    assert len(rt.conclusion) == 500

    # 501자는 거부
    with pytest.raises(ValidationError):
        ReasoningTraceSchema(
            steps=["s1"],
            conclusion="x" * 501,
        )
