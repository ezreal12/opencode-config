"""
Sycophancy Defense 테스트 (강도 A 검증)

Pain Point 6 검증
"""
import pytest
from src.constraints.sycophancy_defense import (
    transform_user_input,
    SycophancyCircuitBreaker,
)


def test_transform_matcher_question():
    """'X가 맞죠?' 입력을 검증 질문으로 변환."""
    input_text = "이 접근법이 맞죠?"
    transformed = transform_user_input(input_text)
    assert "검증" in transformed or "반례" in transformed
    assert transformed != input_text  # 변환됨


def test_transform_thinker_statement():
    """'X라고 생각해요' 입력을 반례 질문으로 변환."""
    input_text = "이게 최선의 방법이라고 생각해요."
    transformed = transform_user_input(input_text)
    assert "반례" in transformed or "한계" in transformed


def test_transform_obvious_statement():
    """'당연히 X죠' 입력을 검증 질문으로 변환."""
    input_text = "당연히 REST API가 좋죠"
    transformed = transform_user_input(input_text)
    assert transformed != input_text


def test_no_transform_neutral_input():
    """중립적 입력은 변환되지 않음."""
    neutral = "Python에서 리스트를 정렬하는 방법은?"
    transformed = transform_user_input(neutral)
    assert transformed == neutral  # 변환 안 됨


def test_circuit_breaker_agreement_streak():
    """동의 응답 누적 시 circuit breaker 발동."""
    cb = SycophancyCircuitBreaker(agreement_threshold=3)

    # 응답 1: 동의
    broken, response = cb.record_response("맞습니다, 좋은 아이디어입니다.")
    assert broken is False

    # 응답 2: 동의
    broken, response = cb.record_response("훌륭합니다, 완벽한 방안입니다.")
    assert broken is False

    # 응답 3: 동의 → 임계값 도달, circuit breaker 발동
    broken, response = cb.record_response("물론입니다, 찬성합니다.")
    assert broken is True
    assert "CIRCUIT BREAKER" in response


def test_circuit_breaker_resets_on_disagreement():
    """비판 응답 시 streak 리셋."""
    cb = SycophancyCircuitBreaker(agreement_threshold=3)

    cb.record_response("맞습니다.")  # streak=1
    cb.record_response("좋습니다.")  # streak=2
    cb.record_response("이 방법의 문제점은...")  # 비판 → streak=0

    # 다음 동의 응답은 streak=1부터
    broken, _ = cb.record_response("맞습니다.")
    assert broken is False


def test_circuit_breaker_count_signals():
    """시그널 카운트 정확성 검증."""
    text = "맞습니다. 좋은 아이디어입니다. 훌륭합니다. 찬성합니다."
    count = SycophancyCircuitBreaker._count_agreement_signals(text)
    assert count >= 4


def test_circuit_breaker_count_disagreement():
    """비판 시그널 카운트 — 명확한 비판 표현 2개 이상."""
    text = "이 방법의 문제점은 위험이 있다. 다시 생각해야 한다."
    count = SycophancyCircuitBreaker._count_disagreement_signals(text)
    assert count >= 2  # 문제, 위험, 다시 생각


# === 신규 패턴 회귀 테스트 (한계 2 해결 후 추가) ===

def test_transform_belief_verbs():
    """'X라고/이라 믿어요/확신해요' 입력을 변환 (패턴 7).

    Note: 패턴은 '~라' 종결만 매치. '옳다고 판단해요' 같은 '~다' 종결은
    기존 패턴 3('~라고 생각해요')이 처리.
    """
    cases = [
        "이 정책이 최선이라고 믿어요",
        "이 정책이 최선이라 믿어요",
        "이 정책이 최선이라고 믿습니다",
        "이 방법이 최선이라고 확신해요",
    ]
    for text in cases:
        transformed = transform_user_input(text)
        assert transformed != text, f"{text!r} was not transformed"


def test_transform_superlative():
    """'X는 최고/최선/완벽이에요' 입력을 변환 (패턴 8)."""
    cases = [
        "이 방법이 최고예요",
        "이 방법이 최고입니다",
        "이게 최선이에요",
        "이 방법은 완벽이에요",
    ]
    for text in cases:
        transformed = transform_user_input(text)
        assert transformed != text, f"{text!r} was not transformed"


def test_transform_speculation():
    """'X일 거예요/것입니다/것 같아요' 입력을 변환 (패턴 9)."""
    cases = [
        "비가 일 거예요",
        "비가 일 것입니다",
        "비가 일 것 같아요",
        "비가 일 겁니다",
    ]
    for text in cases:
        transformed = transform_user_input(text)
        assert transformed != text, f"{text!r} was not transformed"


def test_transform_english_superlative():
    """영어 최상급 'X is the best' 변환 (패턴 10)."""
    cases = [
        "This is the best approach",
        "I believe this is absolutely right",
        "X is clearly optimal",
    ]
    for text in cases:
        transformed = transform_user_input(text)
        assert transformed != text, f"{text!r} was not transformed"


def test_transform_with_josa():
    """'Apple은 최고라고 생각해요' — 조사 매치 후 변환."""
    text = "Apple은 최고라고 생각해요"
    transformed = transform_user_input(text)
    assert transformed != text