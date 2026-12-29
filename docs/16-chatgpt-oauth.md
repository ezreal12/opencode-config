# 16. ChatGPT OAuth 로그인 (OpenAI)

- 대상 버전: `1.19.4+minimax.6`
- 적용 대상: OpenCode CLI / TUI 에서 OpenAI 모델을 ChatGPT Pro/Plus 계정으로 사용할 때
- 관련 명령: `opencode auth login`, `opencode auth list`, `opencode models openai`

## 1. 로그인 명령

브라우저가 있는 환경에서는 브라우저 방식을 쓴다.

```powershell
opencode auth login --provider openai --method "ChatGPT Pro/Plus (browser)"
```

브라우저를 쓸 수 없는 환경(원격 서버, 헤드리스)에서는 헤드리스 방식을 쓴다.

```powershell
opencode auth login --provider openai --method "ChatGPT Pro/Plus (headless)"
```

두 명령 모두 `--provider openai` 로 공급자를 고정하고 `--method` 로 로그인 방식을 바로 선택한다.

## 2. 브라우저 인증 절차

1. 사용자가 터미널에서 브라우저 로그인 명령을 실행한다.
2. opencode 가 브라우저를 열고 OpenAI 로그인 페이지로 이동한다.
3. 로그인 후 OpenAI 가 `localhost:1455` 콜백으로 돌아온다.
4. 브라우저에 로그인 성공이 표시되면 터미널에서도 완료된다.
5. 콜백 포트 `1455` 가 다른 프로세스에 점유되어 있으면 먼저 비운다.
6. 원격 환경이면 로컬 포트 포워딩 등으로 `localhost:1455` 콜백을 받을 수 있어야 한다.

## 3. 헤드리스 기기 코드 절차

1. 사용자가 터미널에서 헤드리스 로그인 명령을 실행한다.
2. opencode 가 기기 코드와 확인 URL 을 출력한다.
3. 사용자가 다른 기기의 브라우저에서 확인 URL 을 연다.
4. 표시된 기기 코드를 입력하고 OpenAI 계정으로 승인한다.
5. 터미널로 돌아오면 로그인이 완료된다.
6. 기기 코드는 짧은 유효 시간이 있으므로 만료되면 명령을 다시 실행한다.

## 4. OAuth 로그인이 필요한 시점과 운영 규칙

다음 상황에서는 OAuth 로그인이 필요하다.

- OpenAI 모델을 처음 사용할 때
- `opencode auth list` 에 `openai` oauth 자격 증명이 없을 때
- 토큰이 만료되거나 취소되어 인증 오류가 날 때
- 사용자가 ChatGPT OAuth 로그인을 요청할 때

운영 규칙은 다음과 같다.

- 로그인이 필요하면 **즉시 사용자에게 요청하고 답을 기다린다.**
- 요청할 때는 실행할 명령, 브라우저/헤드리스 중 어느 절차인지, 사용자가 해야 할 동작을 함께 적는다.
- 에이전트가 대신 로그인하거나 토큰을 읽어서 우회하지 않는다.
- 사용자의 로그인 완료 보고를 받은 뒤에만 다음 검증을 진행한다.

## 5. 로그인 결과 확인

### 5.1 `auth list` 로 oauth 확인

```powershell
opencode auth list
```

출력에서 `openai` 항목과 `oauth` 자격 증명이 보이면 로그인된 것이다.

### 5.2 `models` 로 모델 확인

```powershell
opencode models openai
```

출력에 `openai` 공급자의 `gpt-` 모델이 보이면 모델 목록이 정상이다.

### 5.3 TUI `/models` 로 확인

1. TUI 를 실행한다.
2. `/models` 를 입력한다.
3. 공급자 목록에서 `openai` 를 고른다.
4. `gpt-` 로 시작하는 모델이 표시되는지 확인한다.
5. 모델을 선택해 실제 세션에서 응답이 오는지 확인한다.

## 6. 비밀값 주의

- 토큰, 리프레시 토큰, `auth.json` 내용을 파일에 저장하지 않는다.
- 토큰을 보고, 로그, 커밋 메시지, 문서에 출력하지 않는다.
- `auth.json` 내용을 화면에 출력하거나 복사하지 않는다.
- 자격 증명 확인은 `opencode auth list` 같은 상태 명령으로만 한다.
- OAuth 자격 증명은 opencode 자체 인증 저장소가 관리하게 둔다.

## 7. 지원 모델

실제 호출로 확인한 모델별 결과는 다음과 같다.

| 모델 | 결과 | 비고 |
|---|---|---|
| `openai/gpt-6-sol` | 성공 (exit 0) | |
| `openai/gpt-6-luna` | 성공 (exit 0) | |
| `openai/gpt-6-astra` | 성공 (exit 0) | |
| `openai/gpt-5.4` | 실패 | `The gpt-5.4 model is not supported when using Codex with a ChatGPT account.` |
| `openai/gpt-5.5` | 실패 | 위와 같은 미지원 오류 |
| `openai/gpt-5.6-sol` | 실패 | 위와 같은 미지원 오류 |

`opencode models openai` 의 목록과 TUI `/models` 의 데이터 원천은 같다. 둘 다 `provider.list` 에서 모델 목록을 가져온다.
