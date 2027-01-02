#!/usr/bin/env node
//MISE description="AI CLI・gh・git・MDW 設定値の疎通と整合性を診断する"

import { parseArgs } from "node:util";
import {
  buildAgentInvocation,
  tokenizeCommand,
  type AgentInvocation,
} from "./_lib/agent-client.mts";
import { isMainModule, logInfo, runCli, type TaskResult } from "./_lib/cli.mts";
import {
  getDiffMaxBytes,
  getMaxRewrites,
  isValidRole,
  loadMdwEnv,
  resolveAgentConfig,
  resolveEffort,
  type AgentRole,
  type ResolvedAgentConfig,
} from "./_lib/config.mts";
import { commandExists, execCommand, runGh } from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";
import { REVIEW_PERSPECTIVES } from "./review.mts";

const TASK_NAME = "mdw:check";
const AGY_AUTH_TIMEOUT_MS = 15000;
const ALL_ROLES: readonly AgentRole[] = [
  "implement",
  "docs",
  "evidence",
  "review",
  "adversarial",
];

export interface CheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

export interface CheckOptions {
  cwd?: string;
  role?: AgentRole;
  env?: NodeJS.ProcessEnv;
}

export interface CheckData {
  root?: string;
  checks: CheckItem[];
}

function isSupportedNodeVersion(version: string): boolean {
  const [majorRaw, minorRaw] = version.split(".");
  const major = Number.parseInt(majorRaw ?? "0", 10);
  const minor = Number.parseInt(minorRaw ?? "0", 10);
  return (major === 22 && minor >= 18) || (major === 24 && minor >= 2) || major > 24;
}

export function resolveAgyBinary(
  config: ResolvedAgentConfig,
  invocation: AgentInvocation,
): string {
  if (!config.cmd) {
    return invocation.command;
  }
  const tokens = tokenizeCommand(config.cmd);
  const separatorIndex = tokens.indexOf("--");
  if (separatorIndex >= 0 && separatorIndex + 1 < tokens.length && tokens[separatorIndex + 1]) {
    return tokens[separatorIndex + 1];
  }
  return invocation.command;
}

export async function run(options: CheckOptions = {}): Promise<TaskResult<CheckData>> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const checks: CheckItem[] = [];

  const nodeVersion = process.versions.node;
  const nodeOk = isSupportedNodeVersion(nodeVersion);
  checks.push({
    name: "node",
    ok: nodeOk,
    detail: nodeOk
      ? `v${nodeVersion}`
      : `v${nodeVersion}（22.18+ または 24.2+ を推奨）`,
  });

  const gitOk = await commandExists("git", env);
  checks.push({
    name: "git",
    ok: gitOk,
    detail: gitOk ? "利用可能" : "git が PATH に見つかりません",
  });

  let root: string | undefined;
  try {
    root = await resolveMdwRoot(cwd, env);
    checks.push({
      name: "mdw_root",
      ok: true,
      detail: root,
    });
  } catch (error) {
    checks.push({
      name: "mdw_root",
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const ghOk = await commandExists("gh", env);
  if (!ghOk) {
    checks.push({
      name: "gh",
      ok: false,
      detail: "gh が PATH に見つかりません",
    });
  } else {
    checks.push({
      name: "gh",
      ok: true,
      detail: "利用可能",
    });
    const authResult = await runGh(["auth", "status"], { cwd: root ?? cwd, env });
    checks.push({
      name: "gh_auth",
      ok: authResult.exitCode === 0,
      detail:
        authResult.exitCode === 0
          ? "認証済み"
          : authResult.stderr.trim() || authResult.stdout.trim() || "未認証",
    });
  }

  const targetRoot = root ?? cwd;
  let mergedEnv: Record<string, string> = {};
  try {
    mergedEnv = await loadMdwEnv(targetRoot, env);
    const maxRewrites = getMaxRewrites(mergedEnv);
    const diffMaxBytes = getDiffMaxBytes(mergedEnv);
    checks.push({
      name: "config",
      ok: true,
      detail: `MDW_MAX_REWRITES=${maxRewrites}, MDW_DIFF_MAX_BYTES=${diffMaxBytes}`,
    });
  } catch (error) {
    checks.push({
      name: "config",
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const agyAuthTargets = new Map<string, NodeJS.ProcessEnv>();
  const rolesToCheck = options.role ? [options.role] : ALL_ROLES;
  for (const role of rolesToCheck) {
    try {
      const config = resolveAgentConfig(mergedEnv, role);
      if (role === "review") {
        for (const perspective of REVIEW_PERSPECTIVES) {
          resolveEffort(mergedEnv, role, perspective);
        }
      }
      const invocation = buildAgentInvocation(config, env);
      const exists = await commandExists(invocation.command, invocation.env);
      const effort = config.effort ? `, effort=${config.effort}` : "";
      checks.push({
        name: `agent:${role}`,
        ok: exists,
        detail: exists
          ? `provider=${config.provider}, billing=${config.billing}, cmd=${invocation.command}${effort}`
          : `実行ファイルが見つかりません: ${invocation.command} (provider=${config.provider}, billing=${config.billing}${effort})`,
      });
      if (config.provider === "agy" && config.billing === "subscription" && exists) {
        const agyBin = resolveAgyBinary(config, invocation);
        if (!agyAuthTargets.has(agyBin)) {
          agyAuthTargets.set(agyBin, invocation.env);
        }
      }
    } catch (error) {
      checks.push({
        name: `agent:${role}`,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const hasMultipleAgyBins = agyAuthTargets.size > 1;
  for (const [agyBin, agyEnv] of agyAuthTargets) {
    const checkName = hasMultipleAgyBins ? `agy_auth:${agyBin}` : "agy_auth";
    const agyExists = await commandExists(agyBin, agyEnv);
    if (!agyExists) {
      checks.push({
        name: checkName,
        ok: false,
        detail: `実行ファイルが見つかりません: ${agyBin}`,
      });
      continue;
    }
    try {
      const authResult = await execCommand(agyBin, ["login", "--status"], {
        cwd: targetRoot,
        env: agyEnv,
        timeoutMs: AGY_AUTH_TIMEOUT_MS,
      });
      const authOk = !authResult.timedOut && authResult.exitCode === 0;
      checks.push({
        name: checkName,
        ok: authOk,
        detail: authOk
          ? authResult.stdout.trim() || "認証済み"
          : authResult.stderr.trim() || authResult.stdout.trim() || "未認証",
      });
    } catch (error) {
      checks.push({
        name: checkName,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const check of checks) {
    logInfo(TASK_NAME, `${check.ok ? "OK" : "NG"} ${check.name}: ${check.detail}`);
  }

  const failed = checks.filter((item) => !item.ok);
  if (failed.length > 0) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `診断 NG (${failed.map((item) => item.name).join(", ")})`,
      data: {
        ...(root ? { root } : {}),
        checks,
      },
    };
  }

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      ...(root ? { root } : {}),
      checks,
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        role: { type: "string" },
      },
      strict: true,
    });
    let role: AgentRole | undefined;
    if (values.role !== undefined) {
      if (!isValidRole(values.role)) {
        throw new Error(`不正な --role です: ${values.role}`);
      }
      role = values.role;
    }
    return run({ role });
  });
}
