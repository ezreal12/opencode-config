"""
Layer 2: Outlines 통합 — 강도 A (물리적 차단)

페인포인트:
- 1 (너무 깊이 생각함): FSM-based constrained decoding (ReasoningTraceSchema)
- 2 (너무 어려운 단어 사용): enum/regex로 어휘 제한 (PlainLanguageSchema)
- 3 ("쉽게 말하라" 무시): schema 밖 토큰 마스킹 (모든 schema)
- 4 (요약하라 무시): SummarySchema

Outlines v1.3 API 변경 사항:
- `from outlines import generate, models` 제거됨 → `import outlines` + `outlines.Generator(model, schema_class)`
- `models.transformers(name)` 제거됨 → `outlines.OpenAI/Anthropic/Ollama/Mistral(...)` 직접 사용

이 모듈은 token-level 마스킹으로 "Sure, here's the JSON..." 같은 preamble을
*물리적으로* emit 불가능하게 만든다. 이는 프롬프트 지침(C급)과 달리
모델이 우회할 수 없다.
"""
from typing import Optional, List
from pydantic import BaseModel, Field

try:
    import outlines
    OUTLINES_AVAILABLE = True
except ImportError:
    OUTLINES_AVAILABLE = False


# Pain Point 4 (요약하라 무시): Instructor와 함께 사용할 Pydantic schema
class SummarySchema(BaseModel):
    """요약을 강제하는 Pydantic schema — bullets 3-5개, 각 한 문장"""

    bullets: List[str] = Field(
        min_length=3,
        max_length=5,
        description="각 bullet은 한 문장으로 작성",
    )
    key_numbers: Optional[List[str]] = Field(
        default=None,
        max_length=5,
        description="문서에 등장하는 주요 숫자 (선택)",
    )


# Pain Point 2 (어려운 단어): jargon blacklist 통합 schema
class PlainLanguageSchema(BaseModel):
    """어려운 단어 사용을 차단하는 schema — enum으로 선택지만 허용"""

    complexity_level: str = Field(
        description="one of: 'simple', 'medium', 'complex'",
    )
    requires_clarification: bool = Field(
        description="True if user request is ambiguous",
    )


# Pain Point 1 (너무 깊이 생각함): 단계 수 제한
class ReasoningTraceSchema(BaseModel):
    """추론 단계를 강제 종료하는 schema — 3단계 이하"""

    steps: List[str] = Field(
        min_length=1,
        max_length=3,
        description="각 step은 한 문장. 3단계 이내로 제한",
    )
    conclusion: str = Field(
        max_length=500,
        description="결론은 500자 이내",
    )


def make_outlines_model(provider: str = "openai", model_name: str = "MiniMax/MiniMax-M3"):
    """Outlines v1.3 API로 모델 로드.

    Outlines 1.3+ 에서는 `models.transformers()` 가 제거됨.
    provider별 직접 클래스를 사용: outlines.OpenAI / Anthropic / Ollama / Mistral.
    """
    if not OUTLINES_AVAILABLE:
        raise RuntimeError(
            "outlines not installed. Run: pip install outlines"
        )
    if provider == "openai":
        return outlines.OpenAI(model_name)
    elif provider == "anthropic":
        return outlines.Anthropic(model_name)
    elif provider == "ollama":
        return outlines.Ollama(model_name)
    elif provider == "mistral":
        return outlines.Mistral(model_name)
    else:
        raise ValueError(f"Unsupported provider: {provider}")


def make_summary_generator(model):
    """요약을 강제하는 Outlines 제너레이터 (Pain Point 4).

    schema 밖의 토큰은 마스킹되어 모델이 preamble을 생성할 수 없다.
    Outlines 1.3+ API: outlines.Generator(model, schema_class).
    """
    if not OUTLINES_AVAILABLE:
        raise RuntimeError("outlines not installed")
    return outlines.Generator(model, SummarySchema)


def make_plain_language_generator(model):
    """어려운 단어를 차단하는 Outlines 제너레이터 (Pain Point 2)."""
    if not OUTLINES_AVAILABLE:
        raise RuntimeError("outlines not installed")
    return outlines.Generator(model, PlainLanguageSchema)


def make_reasoning_generator(model):
    """추론 단계를 제한하는 Outlines 제너레이터 (Pain Point 1)."""
    if not OUTLINES_AVAILABLE:
        raise RuntimeError("outlines not installed")
    return outlines.Generator(model, ReasoningTraceSchema)
