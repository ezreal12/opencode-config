---
name: gradle-build
description: Use when a build uses Gradle, an Android build, or gradlew. Prevents the Gradle daemon from holding the tool's stdout pipe open and hanging the call. Also covers hang recovery.
---

# Gradle Build — No Hang

A Gradle build does not hang. The **daemon Gradle leaves running** keeps the
tool's stdout pipe open, so the tool call never returns even after
`BUILD SUCCESSFUL`.

## Why

The bash tool reads stdout until EOF, and EOF needs every write handle closed.
The Gradle client passes its handles to the daemon, which stays alive for the
next build. Redirecting stdout to a file gives the daemon a file handle
instead of the tool's pipe.

## Hard rules

1. Never run Gradle through a PowerShell pipeline (`|`, `Tee-Object`) — the
   daemon inherits the tool pipe.
2. Send stdout and stderr to files with `Start-Process`, wait with
   `Wait-Process -Timeout`, then read the files.
3. Always pass an explicit `timeout` to the bash tool (second safety net).
4. Stop the daemons when done: `gradle --stop` or `gradlew --stop`.

## Verified Windows pattern (2026-10-25, PS 5.1, Gradle 8.9/8.10.2)

```powershell
$out = "$env:TEMP\opencode\g_out.txt"
$err = "$env:TEMP\opencode\g_err.txt"
$p = Start-Process -FilePath "C:\Gradle\bin\gradle.bat" `
  -ArgumentList ":app:assembleDebug","--console=plain" `
  -WorkingDirectory "C:\path\to\project" `
  -RedirectStandardOutput $out -RedirectStandardError $err `
  -NoNewWindow -PassThru
$p | Wait-Process -Timeout 900 -ErrorAction SilentlyContinue
Write-Output ("exit_code=" + $p.ExitCode)
Get-Content $out -Tail 40
Get-Content $err -Tail 20 -ErrorAction SilentlyContinue
```

Run as one bash call with `timeout: 960000`. Both redirects are required —
missing stderr leaves a second inherited handle. If the project has no
`gradlew.bat`, use the system `gradle.bat`.

On Linux/macOS redirect to a file, never the tool pipe:
`gradle :app:assembleDebug --console=plain > build.log 2>&1`.

## Hang recovery

1. Abort the tool call (`Ctrl+C` in the TUI).
2. Find survivors: `Get-CimInstance Win32_Process -Filter "Name='java.exe'"`.
3. Stop them: `gradle --stop`, then `Get-Process -Name java | Where-Object
   { $_.Path -like "*\.gradle\*" } | Stop-Process -Force`.
4. Re-run with the file-redirect pattern.

The same shape applies to MSBuild node reuse (`/nodeReuse:false`), `npm run dev`,
`vite`, `next dev`, `adb logcat` (use `-d`), and `tail -f`.
