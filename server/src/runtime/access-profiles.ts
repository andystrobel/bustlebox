import { execFileSync, spawnSync } from "node:child_process";

/**
 * An access profile maps environment variable names to either literal
 * (non-secret) values or references to macOS Keychain items. Secrets are
 * resolved only at agent start and are passed to that child process only;
 * they never touch process.env of the host or any file.
 */
export type EnvValue =
  | { kind: "literal"; value: string }
  | { kind: "keychain"; service: string; account: string };

export interface AccessProfile {
  id: string;
  /** Variables to set for the child process. */
  env: Record<string, EnvValue>;
  /** Variables to strip from the inherited environment (e.g. stray API keys). */
  unset?: string[];
}

/** Default profile: use the CLI's own subscription login, nothing extra. */
export const SUBSCRIPTION_PROFILE: AccessProfile = {
  id: "subscription",
  env: {},
  // An inherited API key would silently switch Claude Code from the
  // subscription to API billing.
  unset: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK"],
};

export function readKeychainSecret(service: string, account: string): string {
  try {
    return execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trimEnd();
  } catch {
    throw new Error(`The access key is missing in this computer's Keychain (${service}/${account}). Enter it again in Settings → AI providers → Access.`);
  }
}

/** Builds the full environment for one child process. */
export function buildChildEnv(
  profile: AccessProfile,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of profile.unset ?? []) delete env[key];
  for (const [key, value] of Object.entries(profile.env)) {
    env[key] =
      value.kind === "literal" ? value.value : readKeychainSecret(value.service, value.account);
  }
  return env;
}

/** Keychain service for Bedrock keys; the account is the access profile id. */
export const BEDROCK_SERVICE = "bustlebox-bedrock";

/**
 * Stores a secret in this computer's Keychain. The value goes through stdin
 * (`security -i`), never through argv or a file.
 */
export function storeKeychainSecret(service: string, account: string, secret: string): void {
  if (/[\r\n]/.test(secret)) throw new Error("the key must be a single line");
  const quote = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const command = `add-generic-password -U -s ${quote(service)} -a ${quote(account)} -w ${quote(secret)}\n`;
  const out = spawnSync("/usr/bin/security", ["-i"], { input: command, encoding: "utf8" });
  if (out.status !== 0 || /error/i.test(out.stderr ?? "")) throw new Error("could not store the key in the Keychain");
}

export function hasKeychainSecret(service: string, account: string): boolean {
  return spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account], { stdio: "ignore" }).status === 0;
}

export function deleteKeychainSecret(service: string, account: string): void {
  spawnSync("/usr/bin/security", ["delete-generic-password", "-s", service, "-a", account], { stdio: "ignore" });
}

/** Keychain service for access secrets; account = "<profile id>:<VARIABLE>". */
export const ACCESS_SERVICE = "bustlebox-access";
/** The only Keychain services Bustlebox reads or writes. */
export const OWN_SERVICES = [ACCESS_SERVICE, BEDROCK_SERVICE];

/**
 * Variables an access may not set: they decide which programs run and how
 * (or are Bustlebox's own), not who pays.
 */
export const BLOCKED_VARIABLE = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|PWD|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|DYLD_\w*|LD_\w*|BUSTLEBOX_\w*|CLAUDE_CONFIG_DIR|CODEX_HOME|GEMINI_\w*_DIR)$/;

/** Where a secret variable's value is kept. */
export function keychainRef(profileId: string, variable: { name: string; legacy?: boolean }): { service: string; account: string } {
  return variable.legacy ? { service: BEDROCK_SERVICE, account: profileId } : { service: ACCESS_SERVICE, account: `${profileId}:${variable.name}` };
}

/** Billing variables of each runtime that only the access itself may set. */
const BILLING_VARIABLES: Record<string, string[]> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "AWS_PROFILE", "AWS_BEARER_TOKEN_BEDROCK"],
  codex: ["OPENAI_API_KEY", "OPENAI_BASE_URL"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI"],
};

/** The child-process environment of an access; secrets stay Keychain references. */
export function accessEnv(profile: { id: string; runtime: string; variables: Array<{ name: string; value: string; secret: boolean; legacy?: boolean }> }): AccessProfile {
  const env: Record<string, EnvValue> = {};
  for (const variable of profile.variables) {
    if (BLOCKED_VARIABLE.test(variable.name)) continue;
    env[variable.name] = variable.secret ? { kind: "keychain", ...keychainRef(profile.id, variable) } : { kind: "literal", value: variable.value };
  }
  // Nothing inherited may decide where requests go or who pays.
  const unset = (BILLING_VARIABLES[profile.runtime] ?? []).filter((name) => !(name in env));
  return { id: profile.id, env, unset };
}
