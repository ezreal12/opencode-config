// Parallel-Sisyphus v2 - shell command normalization for forbid_commands (round 6, P-1).
//
// A forbidden command such as `git push` was matched against the raw command text only, so `git -C blog push`, `git.exe push`,
// `git  "push"`, `bash -c "git push"` or `git --no-pager push` went through. `normalizedCommands()` turns one shell command line
// into the list of plain sub-commands it contains, in one fixed shape (program name without path and extension, quotes removed,
// single spaces, git global options removed, and `rm` with recursive+force flags in any spelling also as `rm -rf <operands>` / `rm -fr <operands>`),
// so a forbid pattern can be matched against every one of them.
//
// Limits (documented, not hidden): a command built at run time (`$g='git'; & $g push`), a shell alias or a script file that runs
// `git push` inside is not seen. The permission rules and this normalizer stop the forms a model writes by accident or by habit;
// they are not a sandbox.

const SEPARATOR = new Set([";", "&", "|", "\n", "\r", "(", ")", "`"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "cmd", "powershell", "pwsh"]);
const SHELL_C_FLAG = /^(?:-[A-Za-z]*c|\/[ckCK]|-[Cc]ommand)$/;
// Programs that run the rest of the line as a command. Every suffix of their arguments is judged (a flag with an argument such as
// `nice -n 10 git push` or `timeout 5 git push` needs no per-program parsing this way).
const WRAPPERS = new Set(["env", "command", "builtin", "exec", "sudo", "doas", "nohup", "time", "nice", "ionice", "setsid", "call", "start", "xargs", "timeout", "stdbuf", "eval", "then", "do", "else"]);
const LEADING_NOISE = new Set(["{", "}", "!", "&"]);
const GIT_GLOBAL_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source"]);
const GIT_GLOBAL_ATTACHED = /^--(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env|attr-source)=/;
const MAX_DEPTH = 4;
const MAX_FORMS = 60;

/** Splits on ; & | newline ( ) backtick outside quotes. */
function splitSegments(text) {
  const segments = [];
  let current = "";
  let quote = null;
  for (const ch of text) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (SEPARATOR.has(ch)) {
      segments.push(current);
      current = "";
    } else current += ch;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter((s) => s !== "");
}

/** Whitespace-separated tokens with the quote characters removed (`g"it" 'push'` -> `git`, `push`). */
function tokenize(segment) {
  const tokens = [];
  let current = "";
  let has = false;
  let quote = null;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || current !== "") tokens.push(current);
      current = "";
      has = false;
    } else {
      current += ch;
      has = true;
    }
  }
  if (has || current !== "") tokens.push(current);
  return tokens;
}

/** `C:\Program Files\Git\cmd\git.exe` -> `git`. Lower case: the file systems that matter here are case-insensitive. */
function programName(token) {
  const base = String(token).split(/[\\/]/).pop().toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com)$/, "");
}

function normalizeGit(tokens) {
  let i = 1;
  const aliases = new Map();
  while (i < tokens.length) {
    const t = tokens[i];
    if (GIT_GLOBAL_WITH_ARG.has(t) && i + 1 < tokens.length) {
      const m = t === "-c" ? /^alias\.([^=]+)=(.*)$/.exec(tokens[i + 1]) : null;
      if (m) aliases.set(m[1], m[2]);
      i += 2;
    } else if (GIT_GLOBAL_ATTACHED.test(t) || (/^-C./.test(t)) || /^-c.+=/.test(t)) i += 1;
    else if (t.startsWith("-")) i += 1; // --no-pager, -P, -p, --paginate, --bare, --literal-pathspecs ... and options added in later git versions
    else break;
  }
  const rest = tokens.slice(i);
  if (rest.length && aliases.has(rest[0])) rest.splice(0, 1, ...tokenize(aliases.get(rest[0])));
  return ["git", ...rest].join(" ");
}

/**
 * `rm` with BOTH a recursive and a force flag, in any spelling and order (`-fr`, `-r -f`, `-Rf`, `-rfv`, `--recursive --force`):
 * the canonical `rm -rf <operands>` (flags other than r/R/f are dropped), or null when it is not recursive AND forced. A pattern
 * `rm -rf*` therefore matches every spelling, while `rm -r x` and `rm -f x` stay different commands. (round 7)
 */
function rmCanonical(tokens) {
  let recursive = false;
  let force = false;
  const operands = [];
  let flagsEnded = false;
  for (const t of tokens.slice(1)) {
    if (flagsEnded) operands.push(t);
    else if (t === "--") flagsEnded = true;
    else if (t === "--recursive") recursive = true;
    else if (t === "--force") force = true;
    else if (/^-[A-Za-z]+$/.test(t)) {
      if (/[rR]/.test(t)) recursive = true;
      if (t.includes("f")) force = true;
    } else operands.push(t); // GNU rm takes flags after operands too, so scanning goes on
  }
  return recursive && force ? operands : null;
}

function collect(text, depth, out) {
  if (depth > MAX_DEPTH || out.size >= MAX_FORMS) return;
  for (const segment of splitSegments(text)) {
    let tokens = tokenize(segment);
    while (tokens.length && (LEADING_NOISE.has(tokens[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))) tokens = tokens.slice(1);
    if (!tokens.length) continue;
    const program = programName(tokens[0]);
    const plain = [program, ...tokens.slice(1)].join(" ");
    if (SHELLS.has(program) || program === "eval") {
      const flag = program === "eval" ? 0 : tokens.findIndex((t, idx) => idx > 0 && SHELL_C_FLAG.test(t));
      if (flag >= 0) {
        out.add(plain);
        collect(tokens.slice(flag + 1).join(" "), depth + 1, out);
        continue;
      }
    }
    if (WRAPPERS.has(program)) {
      out.add(plain);
      for (let i = 1; i < Math.min(tokens.length, 9); i++) collect(tokens.slice(i).join(" "), depth + 1, out);
      continue;
    }
    if (program === "rm") {
      const operands = rmCanonical(tokens);
      if (operands) for (const flags of ["-rf", "-fr"]) out.add(["rm", flags, ...operands].join(" "));
    }
    out.add(program === "git" ? normalizeGit(tokens) : plain);
    if (program === "git") out.add(plain); // the form with its global options, in case a pattern names them
  }
}

/**
 * Every plain sub-command of a shell command line, normalized (see the header). The result always contains the command itself
 * in collapsed form, so a pattern that matched before still matches.
 */
export function normalizedCommands(command) {
  if (typeof command !== "string" || command.trim() === "") return [];
  const out = new Set();
  collect(command, 0, out);
  out.add(command.trim().replace(/\s+/g, " "));
  return [...out];
}

/**
 * Permission-rule patterns derived from one forbid pattern: the forms OpenCode's own matcher can still see even though it cannot
 * normalize (`git.exe push`, `git -C x push`, `git --no-pager push`). Quoting and whitespace variants are judged by the guard.
 */
export function deriveForbidPatterns(pattern) {
  const core = String(pattern).replace(/^\*+/, "").replace(/\*+$/, "").trim();
  const m = /^([A-Za-z][A-Za-z0-9_-]*)\s+(\S.*)$/.exec(core);
  if (!m) return [];
  const [, program, rest] = m;
  const derived = [`*${program}.exe ${rest}*`, `*${program}.cmd ${rest}*`];
  if (program === "git") derived.push(`*git -* ${rest}*`, `*git.exe -* ${rest}*`);
  return derived.filter((p) => p !== pattern);
}
