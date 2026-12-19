// The environment prefix that oh-my-openagent's `non-interactive-env` hook puts in front of every bash command
// that contains `git` (dist/index.js: NON_INTERACTIVE_ENV ~105693, buildEnvPrefix ~83802, hook ~105731;
// it runs in omO's tool.execute.before BEFORE this plugin's hook).
// The functions below are a literal copy of omO's algorithm, so the tests use the exact text it produces.

export const NON_INTERACTIVE_ENV = {
  CI: "true",
  DEBIAN_FRONTEND: "noninteractive",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  GIT_EDITOR: ":",
  EDITOR: ":",
  VISUAL: "",
  GIT_SEQUENCE_EDITOR: ":",
  GIT_MERGE_AUTOEDIT: "no",
  GIT_PAGER: "cat",
  PAGER: "cat",
  npm_config_yes: "true",
  PIP_NO_INPUT: "1",
  YARN_ENABLE_IMMUTABLE_INSTALLS: "false",
};

function shellEscape(value, shellType) {
  if (value === "") return shellType === "cmd" ? '""' : "''";
  switch (shellType) {
    case "unix":
    case "csh":
      if (/[^a-zA-Z0-9_\-.:\/]/.test(value)) return `'${value.replace(/'/g, "'\\''")}'`;
      return value;
    case "powershell":
      return `'${value.replace(/'/g, "''")}'`;
    case "cmd":
      return `"${value.replace(/%/g, "%%").replace(/"/g, '""')}"`;
    default:
      return value;
  }
}

export function buildEnvPrefix(env, shellType) {
  const entries = Object.entries(env);
  if (entries.length === 0) return "";
  switch (shellType) {
    case "unix": return `export ${entries.map(([k, v]) => `${k}=${shellEscape(v, shellType)}`).join(" ")};`;
    case "csh": return `${entries.map(([k, v]) => `setenv ${k} ${shellEscape(v, shellType)}`).join("; ")};`;
    case "powershell": return `${entries.map(([k, v]) => `$env:${k}=${shellEscape(v, shellType)}`).join("; ")};`;
    case "cmd": return `${entries.map(([k, v]) => `set ${k}=${shellEscape(v, shellType)}`).join(" && ")} &&`;
    default: return "";
  }
}

export const SHELLS = ["powershell", "unix", "csh", "cmd"];

/** What omO's hook does to a command: `${prefix} ${command}`. */
export const omoRewrite = (command, shellType = "powershell") => `${buildEnvPrefix(NON_INTERACTIVE_ENV, shellType)} ${command}`;
