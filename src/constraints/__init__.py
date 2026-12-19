"""
opencode-behavior-constraints: 도구 통합 패키지

5-layer enforcement model:
- Layer 1 (Pre-decision): sycophancy_defense — 입력 변환 + 런타임 회로 차단
- Layer 2 (Pre-generation): outlines_layer — 토큰-레벨 마스킹
- Layer 3 (Pre-execution): opencode.jsonc의 permission 필드 — 도구 호출 게이트
- Layer 4 (Mid-execution): instructor_layer — Pydantic schema 강제
- Layer 5 (Post-execution): guardrails_layer — 결정적 검증
"""