#!/usr/bin/env node
//MISE description="マージ済みかつクリーンな作業用 worktree を安全に削除する"

import { realpathSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  isMainModule,
  logInfo,
  parseIssueNumber,
  runCli,
  type TaskResult,
} from "./_lib/cli.mts";
import { getCleanupIgnoredPaths, loadMdwEnv } from "./_lib/config.mts";
import { execCommandChecked, isSafeBaseRef, runGh, runGit } from "./_lib/git.mts";
import { getWorktreeRootDir, resolveMdwRoot } from "./_lib/root.mts";
import { loadRunState } from "./_lib/run-store.mts";

const TASK_NAME = "mdw:cleanup";

export interface CleanupOptions {
  issue?: number;
  worktreePath?: string;
  force?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CleanupData {
  issue?: number;
  worktreePath: string;
  branch?: string;
  alreadyCleaned: boolean;
  prMerged: boolean;
  localBranchDeleted?: boolean;
  remoteBranchDeleted?: boolean;
}

function normalizePath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function listRegisteredWorktrees(
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<Array<{ path: string; branch?: string }>> {
  const result = await execCommandChecked("git", ["worktree", "list", "--porcelain"], {
    cwd: root,
    env,
  });
  const entries: Array<{ path: string; branch?: string }> = [];
  let current: { path: string; branch?: string } | undefined;

  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) {
        entries.push(current);
      }
      current = { path: line.slice("worktree ".length).trim() };
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line.trim() === "" && current) {
      entries.push(current);
      current = undefined;
    }
  }
  if (current) {
    entries.push(current);
  }
  return entries;
}

function isAllowedIgnoredUntracked(statusLine: string, ignoredPatterns: string[]): boolean {
  if (!statusLine.startsWith("?? ")) {
    return false;
  }
  const relPath = statusLine
    .slice(3)
    .trim()
    .replace(/^"|"$/g, "")
    .replace(/\/+$/, "");
  return ignoredPatterns.some((pattern) => relPath === pattern || relPath.startsWith(`${pattern}/`));
}

async function isBranchAncestorOf(
  root: string,
  branch: string,
  baseRef: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (!isSafeBaseRef(baseRef)) return false;
  const candidates = baseRef.startsWith("origin/")
    ? [`refs/remotes/${baseRef}`, `refs/heads/${baseRef.slice("origin/".length)}`]
    : [baseRef, `refs/remotes/origin/${baseRef}`];
  for (const candidate of candidates) {
    const check = await runGit(["merge-base", "--is-ancestor", "--", branch, candidate], {
      cwd: root,
      env,
    });
    if (check.exitCode === 0) {
      return true;
    }
  }
  return false;
}

async function deleteRemoteBranch(
  root: string,
  branch: string,
  expectedTip: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const opts = { cwd: root, env };
  if ((await runGit(["remote", "get-url", "origin"], opts)).exitCode !== 0) return false;
  const ref = `refs/heads/${branch}`;
  const result = await runGit(["ls-remote", "--heads", "origin", ref], opts);
  if (result.exitCode !== 0) {
    logInfo(TASK_NAME, `警告: origin/${branch} の存在を確認できませんでした。`);
    return false;
  }
  if (!result.stdout.trim()) {
    return false;
  }
  // マージ確認後に別のコミットが push されていたら削除しない。
  const push = await runGit(
    ["push", `--force-with-lease=${ref}:${expectedTip}`, "origin", "--delete", ref],
    opts,
  );
  const deleted = push.exitCode === 0;
  logInfo(TASK_NAME, `${deleted ? "削除" : "警告: 削除失敗"}: origin/${branch}`);
  return deleted;
}

async function isPrMerged(
  root: string,
  prNumber: number,
  branch: string,
  tip: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const result = await runGh(["pr", "view", String(prNumber), "--json", "state,headRefName,headRefOid"], {
    cwd: root,
    env,
  });
  if (result.exitCode !== 0) {
    return false;
  }
  try {
    const parsed = JSON.parse(result.stdout) as { state?: string; headRefName?: string; headRefOid?: string };
    return parsed.state === "MERGED" && parsed.headRefName === branch && parsed.headRefOid === tip;
  } catch {
    return false;
  }
}

export async function run(options: CleanupOptions): Promise<TaskResult<CleanupData>> {
  if (options.issue === undefined && !options.worktreePath) {
    throw new Error("--issue <number> または <worktreePath> を指定してください。");
  }

  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const force = options.force ?? false;
  const root = await resolveMdwRoot(cwd, env);
  const state = options.issue !== undefined ? await loadRunState(root, options.issue) : undefined;

  const targetPath = options.worktreePath
    ? path.resolve(cwd, options.worktreePath)
    : state?.worktreePath ?? path.join(getWorktreeRootDir(root), `issue-${options.issue}`);

  const targetNormalized = normalizePath(targetPath);
  const rootNormalized = normalizePath(root);
  if (targetNormalized === rootNormalized) {
    throw new Error(`親リポジトリ自身は削除できません: ${targetPath}`);
  }

  const registered = await listRegisteredWorktrees(root, env);
  const entry = registered.find((item) => normalizePath(item.path) === targetNormalized);
  const exists = await pathExists(targetPath);

  const branchName = entry?.branch ?? state?.branch;
  const baseRef = state?.base ?? "main";
  const mergedEnv = await loadMdwEnv(root, env);
  const ignoredPatterns = getCleanupIgnoredPaths(mergedEnv);
  const workBranch = branchName && branchName !== baseRef &&
    branchName !== baseRef.replace(/^(?:refs\/remotes\/origin|refs\/heads|origin)\//, "") ? branchName : undefined;
  const missing = !entry && !exists;
  const leftover = missing && !options.worktreePath && workBranch &&
    !registered.some((item) => item.branch === workBranch) &&
    (await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${workBranch}`], { cwd: root, env })).exitCode === 0;
  if (missing && !leftover) {
    await runGit(["worktree", "prune"], { cwd: root, env });
    logInfo(TASK_NAME, `worktree は既に削除済みです: ${targetPath}`);
    return {
      task: TASK_NAME,
      status: "done",
      data: {
        ...(options.issue !== undefined ? { issue: options.issue } : {}),
        worktreePath: targetPath,
        ...(state?.branch ? { branch: state.branch } : {}),
        alreadyCleaned: true,
        prMerged: false,
      },
    };
  }

  let prMerged = false;
  let mergedTip: string | undefined;

  if (!force) {
    if (exists) {
      const statusResult = await execCommandChecked("git", ["status", "--porcelain"], {
        cwd: targetPath,
        env,
      });
      const dirtyLines = statusResult.stdout
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0)
        .filter((line) => !isAllowedIgnoredUntracked(line, ignoredPatterns));

      if (dirtyLines.length > 0) {
        return {
          task: TASK_NAME,
          status: "wait",
          reason: `未コミットの変更が残っているため worktree を削除しません: ${dirtyLines.slice(0, 5).join(", ")}`,
          data: {
            ...(options.issue !== undefined ? { issue: options.issue } : {}),
            worktreePath: targetPath,
            ...(branchName ? { branch: branchName } : {}),
            alreadyCleaned: false,
            prMerged: false,
          },
        };
      }
    }

    if (workBranch) {
      const tip = await runGit(["rev-parse", "--verify", `refs/heads/${workBranch}`], { cwd: root, env });
      if (tip.exitCode === 0 && tip.stdout.trim()) mergedTip = tip.stdout.trim();
      const mergedByGit = mergedTip && await isBranchAncestorOf(root, mergedTip, baseRef, env);
      if (mergedTip && !mergedByGit && state?.prNumber !== undefined) {
        prMerged = await isPrMerged(root, state.prNumber, workBranch, mergedTip, env);
      }
      if (!mergedByGit && !prMerged) {
        return {
          task: TASK_NAME,
          status: "wait",
          reason: `ブランチ ${branchName} が ${baseRef} に未マージのため worktree を削除しません。`,
          data: {
            ...(options.issue !== undefined ? { issue: options.issue } : {}),
            worktreePath: targetPath,
            branch: branchName,
            alreadyCleaned: false,
            prMerged: false,
          },
        };
      }
    }
  }

  if (exists && ignoredPatterns.length > 0) {
    for (const pattern of ignoredPatterns) {
      const candidate = path.resolve(targetPath, pattern);
      if (candidate.startsWith(`${targetNormalized}${path.sep}`)) {
        await rm(candidate, { recursive: true, force: true });
      }
    }
  }

  if (!missing) {
    const removeArgs = ["worktree", "remove", ...(force ? ["--force"] : []), targetPath];
    const removeResult = await runGit(removeArgs, { cwd: root, env });
    if (removeResult.exitCode !== 0 && !(!entry && exists)) {
      throw new Error(
        `worktree の削除に失敗しました (${targetPath}): ${removeResult.stderr.trim() || removeResult.stdout.trim()}`,
      );
    }
    logInfo(TASK_NAME, `worktree を削除: ${targetPath}`);
  }
  await runGit(["worktree", "prune"], { cwd: root, env });

  let localBranchDeleted: boolean | undefined;
  let remoteBranchDeleted: boolean | undefined;
  if (workBranch) {
    const local = await runGit(["branch", "-D", "--", workBranch], { cwd: root, env });
    localBranchDeleted = local.exitCode === 0;
    logInfo(TASK_NAME, `${localBranchDeleted ? "削除" : "警告: 削除失敗"}: ローカル ${branchName}`);
    if (!force && mergedTip) {
      remoteBranchDeleted = await deleteRemoteBranch(root, workBranch, mergedTip, env);
    }
  }

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      ...(options.issue !== undefined ? { issue: options.issue } : {}),
      worktreePath: targetPath,
      ...(branchName ? { branch: branchName } : {}),
      alreadyCleaned: false,
      prMerged,
      localBranchDeleted,
      remoteBranchDeleted,
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values, positionals } = parseArgs({
      options: {
        issue: { type: "string" },
        force: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
    return run({
      issue: values.issue !== undefined ? parseIssueNumber(values.issue) : undefined,
      worktreePath: positionals[0],
      force: values.force,
    });
  });
}
