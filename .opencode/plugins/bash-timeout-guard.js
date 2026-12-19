/**
 * Bash timeout guard — hooks tool.execute.before to refuse bash calls with no explicit timeout.
 *
 * 왜 필요한가: bash tool 은 stdin 이 닫힌 채 spawn 되고, timeout 을 주지 않으면 tool 기본값으로 돈다.
 * 서버 실행·대화형 명령처럼 끝나지 않는 명령은 그동안 TUI 를 점유한다. 규칙은 AGENTS.md §10 /
 * .opencode/instructions/bash-hygiene.md 에 이미 있지만, 규칙만으로는 강제되지 않는다.
 *
 * 차단 방식: throw. OpenCode core 는 tool.execute.before 를 tool 실행 전에 await 하므로,
 * 여기서 던진 Error 메시지가 tool 실행을 막고 tool 결과(error)로 모델에게 전달된다.
 * (omO dist/index.js:119361, :97796 이 쓰는 것과 같은 방식)
 *
 * 도구 이름과 인자: 이 빌드의 bash tool id 는 "bash" 이고, timeout 은 optional number(ms) 다.
 * 스키마에서 timeout 이 생략되면 undefined 이므로, 그 경우가 정확히 이 가드의 대상이다.
 */
export const BashTimeoutGuardPlugin = async ({ client }) => {
  const SERVICE = "bash-timeout-guard";

  // 모델이 그대로 읽고 다음 호출을 고칠 수 있게, 조치를 문장으로 지시한다.
  const MESSAGE = [
    "[BASH TIMEOUT REQUIRED] 이 bash 호출에는 `timeout`(ms) 이 없습니다. 실행되지 않았습니다.",
    "명령의 예상 소요시간을 먼저 계산해 그에 맞는 `timeout` 을 넣고 다시 실행하세요.",
    "명령이 완료되기 전에 timeout 으로 종료되면, timeout 값을 늘려 다시 시도하세요.",
    "서버·데몬·대화형처럼 끝나지 않는 명령은 foreground 로 띄우지 말고,",
    "stdin/stdout/stderr 를 파일로 돌리는 백그라운드 런처로 즉시 반환시킨 뒤 readiness 를 짧은 명령으로 확인하세요.",
  ].join(" ");

  const hasUsableTimeout = (args) =>
    typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0;

  return {
    "tool.execute.before": async (input, output) => {
      if (input?.tool !== "bash") return;
      const args = output?.args ?? {};
      if (hasUsableTimeout(args)) return;

      try {
        await client.app.log({
          body: {
            service: SERVICE,
            level: "warn",
            message: "bash call blocked: no explicit timeout",
            extra: {
              sessionID: input?.sessionID,
              callID: input?.callID,
              command: String(args.command ?? "").slice(0, 200),
              timeout: args.timeout ?? null,
            },
          },
        });
      } catch {
        // 로깅 실패가 차단을 가리면 안 된다.
      }

      throw new Error(MESSAGE);
    },
  };
};
