"""
Guardrails Layer 테스트 (강도 B 검증)

Pain Point 2 검증
"""
import pytest
from src.constraints.guardrails_layer import (
    validate_response_for_jargon,
    DEFAULT_JARGON_BLACKLIST,
)


def test_validate_clean_response():
    """jargon 없는 응답은 빈 리스트를 반환."""
    clean = "이 함수는 사용자 입력을 받아 검증한 후 처리합니다."
    findings = validate_response_for_jargon(clean)
    assert findings == []


def test_validate_delve_jargon():
    """'delve' 사용 시 검출되어야 함."""
    bad = "Let me delve into this topic."
    findings = validate_response_for_jargon(bad)
    assert "delve" in [f.lower() for f in findings]


def test_validate_multiple_jargon():
    """여러 jargon 패턴이 동시에 검출되어야 함."""
    bad = (
        "We need to leverage cutting-edge technology to navigate the complexities "
        "and unlock the potential."
    )
    findings = validate_response_for_jargon(bad)
    assert len(findings) >= 3  # leverage, cutting-edge, navigate, unlock


def test_validate_korean_jargon():
    """순수 한국어 응답에서는 jargon 검출 안 됨."""
    korean = "이것은 한국어 응답입니다. 영어 단어가 전혀 없습니다."
    findings = validate_response_for_jargon(korean)
    assert findings == []

def test_validate_case_insensitive():
    """대소문자 무시 검증."""
    variations = [
        "DELVE into this",
        "Delve into this",
        "delve into this",
        "dElVe into this",
    ]
    for text in variations:
        findings = validate_response_for_jargon(text)
        assert len(findings) >= 1, f"Failed for: {text}"


def test_default_blacklist_has_common_patterns():
    """기본 blacklist가 흔한 LLM slop 단어를 포함하는지 확인."""
    patterns_str = " ".join(DEFAULT_JARGON_BLACKLIST)
    for expected in ["delve", "leverage", "tapestry", "cutting-edge"]:
        assert expected in patterns_str, f"Missing pattern: {expected}"
