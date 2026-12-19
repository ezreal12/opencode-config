# Bash / Terminal Hygiene — System Instructions

Merged from two retired files (bash-hang-prevention.md, bash-mandatory-timeout.md). Both were deleted, so this file is the only source. Use the merge commit in git history as the recovery point, not a sibling file.
Follow it for every `bash` and `interactive_bash` call.

## Shared principle

The bash tool runs commands **without a pseudo-terminal (PTY)** and with stdin
already closed. A command that waits for input never receives it and never
exits; the tool then waits for a stdout EOF that may never arrive.

Three rules cover almost every hang:

1. **Control stdin explicitly.** Close it, or feed it. The syntax depends on the
   OS — see the two sections below.
2. **Never call an interactive command.** See the list below.
3. **Always pass an explicit `timeout`.** A call without `timeout` is a violation. This repository has named two different built-in values for the same field: 120000 ms here and 7200000 ms in the timeout policy. Neither is acceptable. You always set the field, so neither default is reachable.

## OS section 1 — bash (Linux / macOS / Git Bash)

Close stdin with `< /dev/null`. This gives the command an immediate EOF.

```bash
your-command < /dev/null
your-command < /dev/null > output.log 2>&1
```

## OS section 2 — PowerShell 5.1 (Windows)

**`<` is a parse error in PowerShell 5.1. Do not use it.** The parser stops
before running anything:

```
'<' 연산자는 나중에 사용하도록 예약되어 있습니다.
("The '<' operator is reserved for future use.")
```

So `< /dev/null` and `< NUL` both fail. Use one of these two forms instead:

```powershell
# Form A — pipe $null into the command (stdin reaches EOF)
$null | your-command

# Form B — let cmd.exe perform the OS-level redirect
cmd /c "your-command < NUL"
```

Form A is preferred for cmdlets and native executables;
Form B only when the child needs a real OS-level NUL handle.

Never pipe a long-lived child's stdout through a PowerShell pipeline (`|`,
`Tee-Object`). The child inherits the tool's pipe and the call never returns.
Redirect to files with `Start-Process -RedirectStandardOutput` and
`-RedirectStandardError` instead — see the `gradle-build` skill.

## Do not call interactive commands (run them in the user's own terminal)

- Editors: `vim`, `vi`, `nano`, `emacs`, `ed`
- Pagers: `less`, `more`, `man` (use `--pager=cat` or pipe to `cat`)
- Monitors: `top`, `htop`, `btm`, `glances`; fuzzy finders: `fzf`, `sk`, `peco`
- Network prompts: `ssh` without keys, `mysql`/`psql`/`redis-cli`/`mongosh`
  without `-c` or `--eval`, `ftp`, `telnet`
- Administration: `sudo` without `-n`, `passwd`, `adduser`, `visudo`
- Crypto: `gpg` without `--batch --pinentry-mode loopback`, `openssl` on stdin
- Login prompts: `gh auth login`, `npm login`

## Non-interactive flags

```bash
DEBIAN_FRONTEND=noninteractive apt-get install -y pkg
CI=1 npm install
GIT_TERMINAL_PROMPT=0 git push
ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new user@host "cmd"
mysql -B -e "SELECT 1"            # -B = batch, -e = one-shot
```

## Background daemons must redirect all three streams

```bash
# WRONG — stdio inherited, tool hangs
npm run dev &
nohup some_cmd &

# CORRECT — bash
nohup npm run dev < /dev/null > dev.log 2>&1 &
nohup some_cmd < /dev/null &> output.log &
```

```powershell
# CORRECT — PowerShell 5.1 (no `<` operator)
$p = Start-Process -FilePath "some.exe" -ArgumentList "--serve" `
  -RedirectStandardOutput "C:\Temp\out.txt" `
  -RedirectStandardError  "C:\Temp\err.txt" `
  -NoNewWindow -PassThru
$p | Wait-Process -Timeout 600 -ErrorAction SilentlyContinue
```

## Mandatory timeout policy (no exceptions)

Every `bash` / `interactive_bash` call MUST pass an explicit `timeout`. A call
without one is a rule violation, not a style choice.

1. **Estimate first.** Before writing the command, decide how long it should
   take (listing 1 s, single test 30 s, build 1–3 min, full suite 10 min,
   docker pull 2–5 min, DB dump 10–30 min). Write the estimate in the command
   comment when it is not obvious.
2. **Table first, multiplier second.** Pick the row whose expected duration matches the job. If the job is not in the table, use 2–3× the estimate. When the table and the multiplier disagree, the table wins because it encodes measured cases. Record the chosen value and the reason in the command comment.
3. **If the timeout was too short, retry with a larger one.** A timeout kill, a
   wrapper `ChildProcess.kill`, or output that stops mid-command means the
   value was insufficient. Retry the same command with at least 2× the previous
   timeout (cap 7200000) before concluding anything. Record the old and new
   value in the response.
4. **Two failed retries mean it is a hang, not slowness.** Stop retrying and
   follow the hang procedure below (check CPU/log growth, then report).
5. **Do not use a built-in default.** The huge tool default hides a hang for two hours. The only canonical description of the two defaults is `Shared principle` rule 3; do not restate a default value anywhere else in this file.
6. **Long-lived processes are never foreground bash calls.** Servers, daemons
   and watchers must be started by a launcher script that redirects stdin,
   stdout and stderr to files and returns immediately; readiness is checked by a
   separate short command (`curl --max-time 3`, `timeout: 15000`).
7. **No unbounded scans.** Do not run recursive searches over a whole drive or
   home directory. Scope the path, or use the `glob` / `grep` tools.

| Expected duration | Recommended timeout |
|---|---|
| < 5 s (listing, simple grep) | `10000`–`30000` (10–30 s) |
| 5–60 s (small install, one test run) | `60000`–`120000` (1–2 min) |
| 1–5 min (build, larger install, docker pull) | `300000`–`600000` (5–10 min) |
| 5–30 min (full suite, DB migration, image build) | `1800000`–`3600000` (30 min–1 hr) |
| > 30 min (training, big deploy) | `3600000`–`7200000` (1–2 hr) |

```typescript
bash({ command: "ls -la", timeout: 30000 })
bash({ command: "go test ./...", timeout: 600000 })
bash({ command: "docker pull mariadb:10.11", timeout: 600000 })
```

### Background launcher pattern (servers, daemons)

```powershell
# start-server.ps1 -- prints the pid and returns in under a second
$dir = "C:\Temp\myapp"
$p = Start-Process -FilePath "$dir\app.exe" `
  -RedirectStandardInput "$dir\stdin.txt" `
  -RedirectStandardOutput "$dir\out.log" `
  -RedirectStandardError  "$dir\err.log" `
  -PassThru -WindowStyle Hidden
Set-Content "$dir\app.pid" $p.Id -Encoding ASCII -NoNewline
"started pid=$($p.Id)"
```

Call the launcher with `timeout: 30000`, then poll readiness in a second call
with `timeout: 15000` and `curl --max-time 3`. Never hold a bash call open on a
process that is supposed to keep running.

## Hang vs. slow

The test: any output or activity in the last two minutes? A **hang** shows none
(no output, no CPU, no log growth). **Slow but working** shows busy CPU, a growing log, or active I/O.

Check with `ps -p <pid> -o pid,stat,etime,pcpu,comm` (Linux/macOS) or
`Get-Process -Id <pid>` (Windows). Hang = state `S`/`Ss`, `0.0` CPU; working = `R`, non-zero CPU.

## When a hang already happened

1. Tell the user which command is hung; ask them to press `Ctrl+C` in the TUI.
2. Check whether it was slow or hung before retrying:
   - Windows: `Get-Process -Id <pid> | Select-Object Id,CPU,Responding`
   - Linux/macOS: `ps -p <pid> -o pid,stat,etime,pcpu,comm`
3. If it was slow, retry the same command with a larger timeout (policy above).
4. If it was hung, retry once with the non-interactive pattern and an explicit timeout. If it hangs again and this agent's tools map has `interactive_bash`, switch to it. If the tool is off (for example `Verifier-Team-Member`), do not attempt it: stop and report the hang with the command, the timeout values tried, and the last output line.
5. Report both the failed timeout value and the value that worked.
