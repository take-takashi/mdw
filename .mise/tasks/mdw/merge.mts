#!/usr/bin/env node
//MISE description="対象 PR をマージする"

import { parseArgs } from "node:util";
import {
  isMainModule,
  logInfo,
  parseIssueNumber,
  runCli,
  type TaskResult,
} from "./_lib/cli.mts";
import { loadMdwEnv } from "./_lib/config.mts";
import {
  findPrByBranch,
  getPr,
  mergePr,
  runGit,
  type MergeMethod,
} from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";
import { loadRunState } from "./_lib/run-store.mts";

const TASK_NAME = "mdw:merge";
const VALID_METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

export interface MergeOptions {
  issue?: number;
  prNumber?: number;
  method?: MergeMethod;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface MergeData {
  issue?: number;
  prNumber: number;
  prUrl?: string;
  method: MergeMethod;
  alreadyMerged: boolean;
}

function parseMergeMethod(raw: string | undefined): MergeMethod {
  const value = (raw?.trim() || "merge").toLowerCase();
  if (!(VALID_METHODS as readonly string[]).includes(value)) {
    throw new Error(
      `不正なマージ方式です: ${raw}（許可値: ${VALID_METHODS.join(", ")}）`,
    );
  }
  return value as MergeMethod;
}

export async function run(options: MergeOptions): Promise<TaskResult<MergeData>> {
  if (options.issue === undefined && options.prNumber === undefined) {
    throw new Error("--issue <number> または --pr <number> を指定してください。");
  }

  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const root = await resolveMdwRoot(cwd, env);
  const mergedEnv = await loadMdwEnv(root, env);
  const method = parseMergeMethod(options.method ?? mergedEnv.MDW_MERGE_METHOD);
  const state = options.issue !== undefined ? await loadRunState(root, options.issue) : undefined;
  const execOpts = { cwd: root, env };

  let prNumber = options.prNumber ?? state?.prNumber;
  let prUrl = state?.prUrl;

  if (prNumber === undefined && state?.branch) {
    const found = await findPrByBranch(state.branch, execOpts);
    if (found) {
      prNumber = found.number;
      prUrl = found.url;
    }
  }

  if (prNumber === undefined) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: "マージ対象の PR 番号を特定できませんでした。先に mdw:pr を実行するか --pr を指定してください。",
    };
  }

  const prInfo = await getPr(prNumber, execOpts);
  prUrl = prInfo.url || prUrl;
  const stateUpper = prInfo.state.toUpperCase();

  if (stateUpper === "MERGED") {
    logInfo(TASK_NAME, `PR #${prNumber} は既にマージ済みです`);
    return {
      task: TASK_NAME,
      status: "done",
      data: {
        ...(options.issue !== undefined ? { issue: options.issue } : {}),
        prNumber,
        ...(prUrl ? { prUrl } : {}),
        method,
        alreadyMerged: true,
      },
    };
  }

  if (stateUpper === "CLOSED") {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `PR #${prNumber} はマージされずクローズされています。`,
      data: {
        ...(options.issue !== undefined ? { issue: options.issue } : {}),
        prNumber,
        ...(prUrl ? { prUrl } : {}),
        method,
        alreadyMerged: false,
      },
    };
  }

  const mergeResult = await mergePr(prNumber, method, execOpts);
  if (mergeResult.exitCode !== 0) {
    const detail =
      mergeResult.stderr.trim() || mergeResult.stdout.trim() || `exitCode=${mergeResult.exitCode}`;
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `PR #${prNumber} のマージに失敗しました: ${detail}`,
      data: {
        ...(options.issue !== undefined ? { issue: options.issue } : {}),
        prNumber,
        ...(prUrl ? { prUrl } : {}),
        method,
        alreadyMerged: false,
      },
    };
  }

  const baseBranch = (state?.base ?? prInfo.baseRefName ?? "main").replace(/^origin\//, "");
  await runGit(["fetch", "origin", baseBranch], execOpts);
  logInfo(TASK_NAME, `PR #${prNumber} を ${method} でマージしました`);

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      ...(options.issue !== undefined ? { issue: options.issue } : {}),
      prNumber,
      ...(prUrl ? { prUrl } : {}),
      method,
      alreadyMerged: false,
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        issue: { type: "string" },
        pr: { type: "string" },
        method: { type: "string" },
      },
      strict: true,
    });
    const prNumber = values.pr !== undefined ? parseIssueNumber(values.pr) : undefined;
    return run({
      issue: values.issue !== undefined ? parseIssueNumber(values.issue) : undefined,
      prNumber,
      method: values.method !== undefined ? parseMergeMethod(values.method) : undefined,
    });
  });
}
