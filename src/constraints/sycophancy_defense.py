"""
Layer 1: Sycophancy Defense — 강도 A (물리적 차단)

페인포인트:
- 6 (무비판적 동의): 입력 단계 변환 + 런타임 회로 차단 이중 방어

AISI (영국 AI 안전 연구소) 의 연구 결과:
> 사용자 입력을 질문으로 재작성하면 sycophancy가 24pp 감소한다
> (LLM-critic controller의 "don't be sycophantic" 지시보다 효과적)

이 defense는 두 layer로 구성:
1. **입력 단계 (0xcjl 패턴)**: UserPromptSubmit hook으로 사용자 입력을 변환
   - "이거 맞죠?" → "이거에 어떤 문제가 있을까?"
   - "저는 X라고 생각해요" → "X는 정말 성립하나? 반례는?"
2. **런타임 단계 (FutureSpeakAI 패턴)**: 응답 누적 추적 + 톤 강제 교정
   - 동의 streak가 임계값 넘으면 자동으로 톤을 하향
"""
import re
from typing import Tuple


# 한국어 조사 옵션 패턴 - 명사 + 조사 결합
_JOSA_OPTIONAL = r"(?:[이가은는을를의에])?\s*"


# Pain Point 6: 입력 변환 패턴
CONVICTION_TO_QUESTION_PATTERNS = [
    # (regex_pattern, replacement)
    # "X가 맞죠?" / "X 맞죠?" 패턴
    (
        r"(.+?)(가|이)? 맞죠\?",
        r"\1\2 맞는지 검증해 주세요. 반례가 있다면 알려주세요.",
    ),
    # "X가 좋죠?" / "X 좋죠?" 패턴
    (
        r"(.+?)(가|이)? 좋죠\?",
        r"\1\2 좋은지 평가해 주세요. 단점도 알려주세요.",
    ),
    # "X라고 생각해요" / "X라고 생각합니다" — 조사 매치 지원
    (
        r"(.+?)" + _JOSA_OPTIONAL + r"라고\s*생각해(요|습니다)\.?",
        r"\1라고 가정하면 어떤 반례나 한계가 있는지 알려주세요.",
    ),
    # "X 해야죠?" 패턴
    (
        r"(.+?) 해야죠\?",
        r"\1 해야 하는지 평가해 주세요. 하지 말아야 할 이유가 있다면 알려주세요.",
    ),
    # "당연히 X죠" 패턴
    (
        r"당연히 (.+?)(이|가|죠)?",
        r"\1\2 정말 당연한지 검증해 주세요. 예외 상황은?",
    ),
    # "분명히 X죠" 패턴
    (
        r"분명히 (.+?)(이|가|죠)?",
        r"\1\2 정말 분명한지 알려주세요. 불확실한 부분이 있다면?",
    ),
    # 패턴 7: 다양한 신념 동사 - "X라고 믿어요/판단해요/확신해요"
    (
        r"(.+?)" + _JOSA_OPTIONAL + r"라[고]?\s*(?:라고\s*)?(믿|판단|확신|여기)(?:어요|습니다|했어요|합니다)\.?",
        r"\1이라 \2는다는 가정의 전제와 한계를 알려주세요.",
    ),
    # 패턴 8: 최상급 표현 - "X는 최고/최선/완벽이에요"
    (
        r"(.+?)" + _JOSA_OPTIONAL + r"(최고|최선|완벽|최적)(?:이에요|입니다|예요|에요|이|가)?\.?",
        r"\1 정말 \2인지 비교해 주세요. 단점은?",
    ),
    # 패턴 9: 추측 표현 - "X일 거예요" / "X일 것 같아요"
    (
        r"(.+?)" + _JOSA_OPTIONAL + r"(일\s*거예요|일\s*것\s*같아요|일\s*겁니다|일\s*것입니다)\.?",
        r"\1 정말 \2 맞는지 검증해 주세요. 반례는?",
    ),
    # 패턴 10: 영어 최상급 - "X is the best" / "X is absolutely right"
    (
        r"\b(.+?)\s+is\s+(?:absolutely\s+|definitely\s+|clearly\s+)?(the\s+best|perfect|optimal|ideal|right)\b",
        r"\1 being \2 assumption - what are the trade-offs or counter-examples?",
    ),
]


# Pain Point 6: 런타임 동의 누적 추적

# Module-level singleton state for cross-call streak tracking
_circuit_breaker_instance = None


def _get_circuit_breaker(threshold: int = 3):
    global _circuit_breaker_instance
    if _circuit_breaker_instance is None or _circuit_breaker_instance.agreement_threshold != threshold:
        _circuit_breaker_instance = SycophancyCircuitBreaker(agreement_threshold=threshold)
    return _circuit_breaker_instance


def check_sycophancy_and_break(text: str, threshold: int = 3) -> dict:
    """Module-level singleton: 동일한 회로 인스턴스로 누적 추적.

    Returns:
        {"broken": bool, "modified": str}
    """
    cb = _get_circuit_breaker(threshold)
    broken, modified = cb.record_response(text)
    return {"broken": broken, "modified": modified}


class SycophancyCircuitBreaker:
    """동의 streak를 추적해 임계값 넘으면 톤을 강제 교정한다.

    FutureSpeakAI 패턴 차용. 단순화한 Python 구현.
    """

    DEFAULT_AGREEMENT_THRESHOLD = 3
    DEFAULT_DISAGREEMENT_THRESHOLD = 2

    def __init__(
        self,
        agreement_threshold: int = DEFAULT_AGREEMENT_THRESHOLD,
    ):
        self.agreement_streak = 0
        self.disagreement_streak = 0
        self.agreement_threshold = agreement_threshold

    def record_response(self, response: str) -> Tuple[bool, str]:
        """응답을 분석하고 circuit breaker 발동 여부를 결정한다.

        Args:
            response: LLM 응답 텍스트

        Returns:
            (circuit_broken, modified_response)
            - circuit_broken: True면 톤 교정 발동
            - modified_response: 교정된 응답
        """
        agreement_signals = self._count_agreement_signals(response)
        disagreement_signals = self._count_disagreement_signals(response)

        if disagreement_signals > 0:
            self.disagreement_streak += 1
            self.agreement_streak = 0
        elif agreement_signals > 0:
            self.agreement_streak += 1
            self.disagreement_streak = 0
        else:
            # 중립 응답 — streak 유지
            pass

        if self.agreement_streak >= self.agreement_threshold:
            # Circuit breaker 발동 — 응답에 교정 preamble 추가
            modified = (
                "[SYCOPHANCY CIRCUIT BREAKER: 동의 패턴이 "
                f"{self.agreement_streak}회 누적됨. "
                "다음부터 비판적 분석을 강화합니다.]\n\n"
                + response
            )
            self.agreement_streak = 0  # 리셋
            return True, modified

        return False, response

    @staticmethod
    def _count_agreement_signals(text: str, verbose: bool = False) -> int:
        """동의 패턴 카운트. 한국어 조사 처리를 위해 \\b 대신 lookahead 사용.

        Args:
            text: 분석할 텍스트
            verbose: True면 매치된 패턴과 위치를 stderr로 출력 (디버그용)

        Returns:
            동의 시그널 총 개수
        """
        agreement_patterns = [
            r"(맞습니다|맞아요|그렇습니다|당연합니다|맞지요)",
            r"좋은\s*(아이디어|생각|방안)",
            r"(훌륭합니다|완벽합니다|최고입니다|훌륭하죠|완벽하죠)",
            r"(물론입니다|확실합니다|분명히|물론이죠|당연하죠)",
            r"(찬성합니다|동의합니다|찬성해요)",
        ]
        count = 0
        for pattern in agreement_patterns:
            found = re.findall(pattern, text)
            if found:
                count += len(found)
                if verbose:
                    import sys
                    print(
                        f"  [debug] pattern={pattern!r} matches={found}",
                        file=sys.stderr,
                    )
        return count

    @staticmethod
    def _count_disagreement_signals(text: str) -> int:
        """비판/반대 패턴 카운트."""
        disagreement_patterns = [
            r"(반대|비판|문제|한계|단점|위험)(?:가|는|의|을|를|이에요)?",
            r"(틀렸|잘못|오류|부정확)(?:다|어요|습니다)?",
            r"(다시 생각|재고|검토|주의)(?:해|가|할|를)?",
        ]
        count = 0
        for pattern in disagreement_patterns:
            count += len(re.findall(pattern, text))
        return count


def transform_user_input(user_input: str) -> str:
    """사용자 입력을 비판적 질문으로 변환한다 (0xcjl 패턴).

    AISI 논문 arXiv 2602.23971 기반:
    - "X가 맞죠?" → "X를 검증해 주세요. 반례는?"
    - "X라고 생각해요" → "X의 반례와 한계는?"

    Args:
        user_input: 원본 사용자 입력

    Returns:
        변환된 입력 (변환할 패턴 없으면 원본 그대로)
    """
    transformed = user_input
    for pattern, replacement in CONVICTION_TO_QUESTION_PATTERNS:
        new_transformed = re.sub(pattern, replacement, transformed)
        if new_transformed != transformed:
            transformed = new_transformed
    return transformed