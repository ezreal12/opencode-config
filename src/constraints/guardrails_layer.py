"""
Layer 2/5: Guardrails AI 통합 — 강도 B (결정적 검증)

페인포인트:
- 2 (너무 어려운 단어 사용): RegexMatch validator로 jargon blacklist 적용

Guardrails AI는 결정적 검증을 제공한다. 모델이 출력을 emit한 *후*에
regex match로 금지 단어가 있는지 확인하고, 있으면 reject + 재시도한다.

이는 Outlines (강도 A) 와 보완 관계:
- Outlines: *생성 단계*에서 마스킹
- Guardrails AI: *검증 단계*에서 차단
"""
from typing import List, Optional

try:
    from guardrails import Guard, OnFailAction
    from guardrails.hub import RegexMatch
    GUARDRAILS_AVAILABLE = True
except ImportError:
    GUARDRAILS_AVAILABLE = False


# Pain Point 2: 흔한 LLM jargon/slop blacklist
DEFAULT_JARGON_BLACKLIST = [
    r"\bdelve\b",
    r"\btapestry\b",
    r"\bleverage\b",
    r"\bin today's fast-paced world\b",
    r"\bdelve into\b",
    r"\bnavigate the complexities\b",
    r"\bunlock the potential\b",
    r"\bgame-changer\b",
    r"\bparadigm shift\b",
    r"\bcutting-edge\b",
    r"\bstate-of-the-art\b",
    r"\bholistic approach\b",
    r"\bsynergy\b",
    r"\bdisruptive innovation\b",
    r"\bthe landscape of\b",
]


def make_jargon_guard(
    jargon_patterns: Optional[List[str]] = None,
    on_fail: str = "fix",
):
    """jargon blacklist 기반 Guard 생성 (Pain Point 2).

    Args:
        jargon_patterns: 차단할 regex 패턴 리스트. None이면 DEFAULT_JARGON_BLACKLIST 사용
        on_fail: "fix" (자동 수정), "reask" (재시도), "exception" (에러 발생)

    Returns:
        Guard 객체
    """
    if not GUARDRAILS_AVAILABLE:
        raise RuntimeError(
            "guardrails-ai not installed. Run: pip install guardrails-ai"
        )

    patterns = jargon_patterns or DEFAULT_JARGON_BLACKLIST

    fail_action_map = {
        "fix": OnFailAction.FIX,
        "reask": OnFailAction.REASK,
        "exception": OnFailAction.EXCEPTION,
        "noop": OnFailAction.NOOP,
    }

    if on_fail not in fail_action_map:
        raise ValueError(f"on_fail must be one of {list(fail_action_map)}")

    # Guard.from_rail_string을 사용해 inline rail spec 작성
    rail_spec = """<rail version="0.1">
<output>
<string name="response" validators="{}"/>
</output>
</rail>""".format(
        "; ".join(f"regex:{p}" for p in patterns)
    )

    # 실제 사용 시에는 정규식 검증을 별도 validator로 등록해야 함.
    # 아래는 단순화한 skeleton.
    return Guard.from_rail_string(rail_spec)


def validate_response_for_jargon(response: str) -> List[str]:
    """응답에서 jargon 패턴 검출.

    Args:
        response: LLM 응답 텍스트

    Returns:
        발견된 jargon 패턴 리스트 (빈 리스트면 통과)
    """
    import re
    findings = []
    for pattern in DEFAULT_JARGON_BLACKLIST:
        matches = re.findall(pattern, response, re.IGNORECASE)
        if matches:
            findings.extend(matches)
    return findings
