/**
 * Experience system plugin entry.
 *
 * Scope: the new `exp-system-agent` profile only. Every other agent
 * (OpenCode-Builder, Verifier-Sisyphus, Verifier-Worker,
 * Verifier-Team-Member, ...) is untouched: no exp_learn tool call is
 * accepted, no experience block is injected, no retry prompt is sent, and no
 * completion tool is blocked.
 *
 * The plugin does not import any archived exp_agent module. It calls the
 * global experience service over HTTP (one SQLite DB outside the repo, shared
 * by all projects and sessions) and adds only:
 *   1. exp_learn (the single write path), and
 *   2. the labeled experience block in the system prompt.
 *
 * All vs_* behavior and rules from Verifier-Sisyphus are preserved.
 *
 * OpenCode loads this file automatically from .opencode/plugins/*.js.
 * Only one function is exported on purpose: OpenCode calls every export of a
 * plugin module as a plugin factory.
 *
 * The global service default is http://127.0.0.1:18791 (install.ps1 and
 * service.py use the same port). EXPERIENCE_SERVICE_URL / EXP_AGENT_URL
 * override it when set.
 */
import { tool } from "@opencode-ai/plugin";
import { createExperienceSystem } from "./experience-system/core.mjs";

export const ExperienceSystemPlugin = async (input = {}, options = {}) => {
  if (globalThis.__EXPERIENCE_SYSTEM_ACTIVE__) {
    return {};
  }
  globalThis.__EXPERIENCE_SYSTEM_ACTIVE__ = true;
  const created = createExperienceSystem({
    tool,
    client: options.client ?? input.client,
    directory: options.directory ?? input.directory,
    fetchImpl: options.fetchImpl,
    baseUrl: options.baseUrl,
    env: options.env ?? process.env,
    log: options.log ?? (() => {}),
    audit: options.audit,
    auditPath: options.auditPath,
    auditRaw: options.auditRaw,
    idleRetryLimit: options.idleRetryLimit,
    threshold: options.threshold,
  });
  return created.hooks;
};
