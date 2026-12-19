"""
Layer 4: Instructor 통합 — 강도 B (결정적 검증)

페인포인트:
- 4 ("요약하라" 무시): Pydantic schema로 요약의 구조와 길이 강제

Instructor는 LLM 출력을 Pydantic 모델로 검증한다.
schema에 맞지 않으면 자동 reject + 재시도한다.
"""
from typing import List, Optional
from pydantic import BaseModel, Field

try:
    import instructor
    from openai import OpenAI
    INSTRUCTOR_AVAILABLE = True
except ImportError:
    INSTRUCTOR_AVAILABLE = False


# Pain Point 4: 요약 강제 schema
class ForcedSummary(BaseModel):
    """요약을 강제하는 schema — 3-5 bullets, 각 한 문장"""

    title: str = Field(
        max_length=100,
        description="요약 제목 (100자 이내)",
    )
    bullets: List[str] = Field(
        min_length=3,
        max_length=5,
        description="핵심 요약 bullets (3-5개, 각 한 문장)",
    )
    one_line_summary: str = Field(
        max_length=200,
        description="한 문장 요약 (200자 이내)",
    )


# Pain Point 3 ("쉽게 말하라" 무시): 단순 응답 강제
class SimpleAnswer(BaseModel):
    """단순 응답 schema — 최대 2문장"""

    answer: str = Field(
        max_length=300,
        description="응답 (300자 이내, 최대 2문장)",
    )
    needs_clarification: bool = Field(
        description="True if clarification is needed",
    )


def make_instructor_client():
    """Instructor 클라이언트 생성 (OpenAI 호환).

    Note: OpenCode가 MiniMax-M3 provider를 쓰므로 OpenAI 호환 인터페이스 사용.
    """
    if not INSTRUCTOR_AVAILABLE:
        raise RuntimeError(
            "instructor not installed. Run: pip install instructor"
        )
    # OpenCode 환경변수: OPENAI_API_KEY + OPENAI_BASE_URL
    base_client = OpenAI()
    return instructor.from_openai(base_client)


def summarize_with_constraints(
    client,
    document: str,
    max_retries: int = 3,
) -> ForcedSummary:
    """문서를 요약하되 Pydantic schema로 강제 (Pain Point 4).

    Args:
        client: Instructor client
        document: 요약할 문서
        max_retries: 재시도 횟수

    Returns:
        ForcedSummary 객체
    """
    if not INSTRUCTOR_AVAILABLE:
        raise RuntimeError("instructor not installed")

    return client.chat.completions.create(
        model="MiniMax/MiniMax-M3",
        response_model=ForcedSummary,
        max_retries=max_retries,
        messages=[
            {
                "role": "system",
                "content": (
                    "다음 문서를 요약하라. 3-5개 bullets, 각 한 문장. "
                    "추가 설명, preamble, closings 없이 bullets만 출력하라."
                ),
            },
            {
                "role": "user",
                "content": document,
            },
        ],
    )


def answer_simply(
    client,
    question: str,
    max_retries: int = 3,
) -> SimpleAnswer:
    """단순 응답 생성 (Pain Point 3 — "쉽게 말하라" 무시).

    Args:
        client: Instructor client
        question: 사용자 질문
        max_retries: 재시도 횟수

    Returns:
        SimpleAnswer 객체 (max 300자)
    """
    if not INSTRUCTOR_AVAILABLE:
        raise RuntimeError("instructor not installed")

    return client.chat.completions.create(
        model="MiniMax/MiniMax-M3",
        response_model=SimpleAnswer,
        max_retries=max_retries,
        messages=[
            {
                "role": "system",
                "content": (
                    "질문에 300자 이내, 최대 2문장으로 답하라. "
                    "전문용어는 첫 사용 시 정의하거나 쉬운 말로 대체하라. "
                    "preamble, closings, hedging 없이 답만 출력하라."
                ),
            },
            {
                "role": "user",
                "content": question,
            },
        ],
    )
