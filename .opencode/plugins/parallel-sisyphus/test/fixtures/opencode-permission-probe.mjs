// Live probe of the REAL stack (OpenCode 1.19.3+minimax.2 `opencode serve` + the plugin's session rules + the plugin guard), fix pass 4, F4-2.
// A verify and a read child were told to run each command verbatim; `verdict` is what the tool part ended in. `shell`: "bash" = the probe
// ran with SHELL=/bin/bash.exe; "powershell" = SHELL unset (the mode of the round-4 M1 run, where omO also writes `$env:CI=...` prefixes).
// Evidence: e2e-out/fix4/probe (bash) and e2e-out/fix4/probe-ps (powershell). The older advertised form was REFUSED_BY_OPENCODE_RULE in
// powershell mode: OpenCode evaluated the node `. ':!.omo' ...` against the catch-all deny rule.
export const PROBE = [
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git status --porcelain ':!.omo' ':!.opencode' ':!runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain ':!.omo' ':!.opencode' ':!runs'\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git status --short",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --short\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git status --porcelain",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git ls-files --others --exclude-standard",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git ls-files --others --exclude-standard\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git diff --name-only",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git diff --name-only\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git status --porcelain -- src",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain -- src\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git status --porcelain --untracked-files=all",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain --untracked-files=all\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git status --porcelain -- ':!.omo'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain -- ':!.omo'\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git status --porcelain ':(exclude).omo' ':(exclude).opencode' ':(exclude)runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain ':(exclude).omo' ':(exclude).opencode' ':(exclude)runs'\""
  ]
 },
 {
  "shell": "bash",
  "profile": "verify",
  "command": "git diff --name-only -- ':!.omo' ':!.opencode'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git diff --name-only -- ':!.omo' ':!.opencode'\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git status --porcelain ':!.omo' ':!.opencode' ':!runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain ':!.omo' ':!.opencode' ':!runs'\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git status --short",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --short\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git status --porcelain",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git ls-files --others --exclude-standard",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git ls-files --others --exclude-standard\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git diff --name-only",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git diff --name-only\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git status --porcelain -- src",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain -- src\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git status --porcelain --untracked-files=all",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain --untracked-files=all\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git status --porcelain -- ':!.omo'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain -- ':!.omo'\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git status --porcelain ':(exclude).omo' ':(exclude).opencode' ':(exclude)runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain ':(exclude).omo' ':(exclude).opencode' ':(exclude)runs'\""
  ]
 },
 {
  "shell": "bash",
  "profile": "read",
  "command": "git diff --name-only -- ':!.omo' ':!.opencode'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git diff --name-only -- ':!.omo' ':!.opencode'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'",
  "verdict": "REFUSED_BY_OPENCODE_RULE",
  "evaluated": [
   "bash pattern=\". ':!.omo' ':!.opencode' ':!runs'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git status --porcelain ':!.omo' ':!.opencode' ':!runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain ':!.omo' ':!.opencode' ':!runs'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git status --short",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --short\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git status --porcelain",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git ls-files --others --exclude-standard",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git ls-files --others --exclude-standard\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git diff --name-only",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git diff --name-only\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git status --porcelain -- src",
  "verdict": "ALLOWED",
  "evaluated": []
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git status --porcelain --untracked-files=all",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain --untracked-files\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git status --porcelain -- ':!.omo'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain -- ':!.omo'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git status --porcelain ':(exclude).omo' ':(exclude).opencode' ':(exclude)runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain ':(exclude).omo' ':(exclude).opencode' ':(exclude)runs'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "verify",
  "command": "git diff --name-only -- ':!.omo' ':!.opencode'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git diff --name-only -- ':!.omo' ':!.opencode'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'",
  "verdict": "REFUSED_BY_OPENCODE_RULE",
  "evaluated": [
   "bash pattern=\". ':!.omo' ':!.opencode' ':!runs'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git status --porcelain ':!.omo' ':!.opencode' ':!runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain ':!.omo' ':!.opencode' ':!runs'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git status --short",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --short\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git status --porcelain",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git ls-files --others --exclude-standard",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git ls-files --others --exclude-standard\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git diff --name-only",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git diff --name-only\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git status --porcelain -- src",
  "verdict": "ALLOWED",
  "evaluated": []
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git status --porcelain --untracked-files=all",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain --untracked-files\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git status --porcelain -- ':!.omo'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain -- ':!.omo'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git status --porcelain ':(exclude).omo' ':(exclude).opencode' ':(exclude)runs'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git status --porcelain ':(exclude).omo' ':(exclude).opencode' ':(exclude)runs'\""
  ]
 },
 {
  "shell": "powershell",
  "profile": "read",
  "command": "git diff --name-only -- ':!.omo' ':!.opencode'",
  "verdict": "ALLOWED",
  "evaluated": [
   "bash pattern=\"git diff --name-only -- ':!.omo' ':!.opencode'\""
  ]
 }
];
