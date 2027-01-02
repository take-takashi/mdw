import { readFile } from "node:fs/promises";
import path from "node:path";
import { getMdwDir } from "./root.mts";

export type AgentRole = "implement" | "docs" | "evidence" | "review" | "adversarial";
export type AgentSubRole = "security" | "architecture" | "quality";
export type ProviderName = "claude" | "codex" | "agy";
export type BillingMode = "subscription" | "api";

export interface ResolvedAgentConfig {
  role: AgentRole;
  subRole?: AgentSubRole;
  provider: ProviderName;
  model?: string;
  billing: BillingMode;
  effort?: string;
  cmd?: string;
  args?: string;
}

const VALID_PROVIDERS: readonly ProviderName[] = ["claude", "codex", "agy"];
const VALID_BILLINGS: readonly BillingMode[] = ["subscription", "api"];
const VALID_ROLES: readonly AgentRole[] = [
  "implement",
  "docs",
  "evidence",
  "review",
  "adversarial",
];

function stripInlineComment(value: string): string {
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === "#" && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function unescapeDoubleQuoted(value: string): string {
  return value.replace(/\\([nrt"\\])/g, (_match, ch: string) => {
    switch (ch) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case '"':
        return '"';
      case "\\":
        return "\\";
      default:
        return ch;
    }
  });
}

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const line = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    const rawValue = line.slice(eqIndex + 1).trim();
    if (!rawValue) {
      result[key] = "";
      continue;
    }
    if (rawValue.startsWith("'")) {
      const endQuote = rawValue.indexOf("'", 1);
      result[key] = endQuote >= 0 ? rawValue.slice(1, endQuote) : rawValue.slice(1);
      continue;
    }
    if (rawValue.startsWith('"')) {
      let endQuote = -1;
      for (let i = 1; i < rawValue.length; i += 1) {
        if (rawValue[i] === "\\" && i + 1 < rawValue.length) {
          i += 1;
          continue;
        }
        if (rawValue[i] === '"') {
          endQuote = i;
          break;
        }
      }
      const inner = endQuote >= 0 ? rawValue.slice(1, endQuote) : rawValue.slice(1);
      result[key] = unescapeDoubleQuoted(inner);
      continue;
    }
    result[key] = stripInlineComment(rawValue);
  }

  return result;
}

async function readOptionalEnvFile(filePath: string): Promise<Record<string, string>> {
  try {
    const content = await readFile(filePath, "utf8");
    return parseDotEnv(content);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return {};
    }
    throw error;
  }
}

export async function loadMdwEnv(
  root: string,
  processEnv: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  const mdwDir = getMdwDir(root);
  const sharedEnv = await readOptionalEnvFile(path.join(mdwDir, "models.env"));
  const localEnv = await readOptionalEnvFile(path.join(mdwDir, "models.local.env"));
  const merged: Record<string, string> = {
    ...sharedEnv,
    ...localEnv,
  };
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

function getNonEmpty(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key];
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function getEffort(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key];
  if (!value?.trim()) {
    return undefined;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)) {
    throw new Error(
      `不正な ${key} 値です。英数字で始まり、英数字・ハイフン・アンダースコアのみ使用できます。`,
    );
  }
  return value;
}

export function isValidRole(value: string): value is AgentRole {
  return (VALID_ROLES as readonly string[]).includes(value);
}

function lookupRoleField(
  env: Record<string, string | undefined>,
  role: AgentRole,
  subRole: AgentSubRole | undefined,
  field: string,
): string | undefined {
  const read = field === "EFFORT" ? getEffort : getNonEmpty;
  const roleKey = role.toUpperCase();
  if (subRole) {
    const subKey = subRole.toUpperCase();
    const subVal = read(env, `MDW_${roleKey}_${subKey}_${field}`);
    if (subVal !== undefined) {
      return subVal;
    }
  }
  const roleVal = read(env, `MDW_${roleKey}_${field}`);
  if (roleVal !== undefined) {
    return roleVal;
  }
  return read(env, `MDW_DEFAULT_${field}`);
}

export function resolveEffort(
  env: Record<string, string | undefined>,
  role: AgentRole,
  subRole?: AgentSubRole,
): string | undefined {
  return lookupRoleField(env, role, subRole, "EFFORT");
}

export function resolveAgentConfig(
  env: Record<string, string | undefined>,
  role: AgentRole,
  subRole?: AgentSubRole,
): ResolvedAgentConfig {
  const rawProvider = lookupRoleField(env, role, subRole, "PROVIDER") ?? "claude";
  if (!(VALID_PROVIDERS as readonly string[]).includes(rawProvider)) {
    throw new Error(
      `不正なプロバイダです (${role}${subRole ? `:${subRole}` : ""}): ${rawProvider}（許可値: ${VALID_PROVIDERS.join(", ")}）`,
    );
  }
  const provider = rawProvider as ProviderName;

  const rawBilling = lookupRoleField(env, role, subRole, "BILLING") ?? "subscription";
  if (!(VALID_BILLINGS as readonly string[]).includes(rawBilling)) {
    throw new Error(
      `不正な課金方式です (${role}${subRole ? `:${subRole}` : ""}): ${rawBilling}（許可値: ${VALID_BILLINGS.join(", ")}）`,
    );
  }
  const billing = rawBilling as BillingMode;

  const model = lookupRoleField(env, role, subRole, "MODEL");
  const effort = resolveEffort(env, role, subRole);

  const roleKey = role.toUpperCase();
  const providerKey = provider.toUpperCase();
  const subKey = subRole?.toUpperCase();

  const cmd =
    (subKey ? getNonEmpty(env, `MDW_${roleKey}_${subKey}_CMD`) : undefined) ??
    getNonEmpty(env, `MDW_${roleKey}_CMD`) ??
    getNonEmpty(env, `MDW_${providerKey}_CMD`);

  const argParts = [
    getNonEmpty(env, `MDW_${providerKey}_ARGS`),
    getNonEmpty(env, `MDW_${roleKey}_ARGS`),
    subKey ? getNonEmpty(env, `MDW_${roleKey}_${subKey}_ARGS`) : undefined,
  ].filter((part): part is string => part !== undefined);

  return {
    role,
    ...(subRole ? { subRole } : {}),
    provider,
    ...(model !== undefined ? { model } : {}),
    billing,
    ...(effort !== undefined ? { effort } : {}),
    ...(cmd !== undefined ? { cmd } : {}),
    ...(argParts.length > 0 ? { args: argParts.join(" ") } : {}),
  };
}

export function getMaxRewrites(env: Record<string, string | undefined>): number {
  const raw = getNonEmpty(env, "MDW_MAX_REWRITES");
  if (raw === undefined) {
    return 3;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`不正な MDW_MAX_REWRITES 値です: ${raw}`);
  }
  return Number.parseInt(raw, 10);
}

export function getDiffMaxBytes(env: Record<string, string | undefined>): number {
  const raw = getNonEmpty(env, "MDW_DIFF_MAX_BYTES");
  if (raw === undefined) {
    return 65536;
  }
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`不正な MDW_DIFF_MAX_BYTES 値です: ${raw}`);
  }
  return Number.parseInt(raw, 10);
}

export function getWorktreeSetupCmd(
  env: Record<string, string | undefined>,
): string | undefined {
  return getNonEmpty(env, "MDW_WORKTREE_SETUP_CMD");
}

export function getCleanupIgnoredPaths(env: Record<string, string | undefined>): string[] {
  const raw = getNonEmpty(env, "MDW_WORKTREE_CLEANUP_IGNORED");
  if (raw === undefined) {
    return [];
  }
  return raw
    .split(/[,\r\n]+/)
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter((entry) => entry.length > 0);
}
