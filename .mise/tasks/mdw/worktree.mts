#!/usr/bin/env node
//MISE description="作業用 Git worktree とブランチを準備する"

import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { tokenizeCommand } from "./_lib/agent-client.mts";
import {
  isMainModule,
  logInfo,
  parseIssueNumber,
  runCli,
  type TaskResult,
} from "./_lib/cli.mts";
import { getWorktreeSetupCmd, loadMdwEnv } from "./_lib/config.mts";
import { execCommand, execCommandChecked, isSafeBaseRef, runGit } from "./_lib/git.mts";
import { getWorktreeRootDir, resolveMdwRoot } from "./_lib/root.mts";
import { ensureWorktreeGitignore, loadRunState, updateRunState } from "./_lib/run-store.mts";

const TASK_NAME = "mdw:worktree";

export interface WorktreeOptions {
  issue: number;
  branch?: string;
  base?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface WorktreeData {
  issue: number;
  branch: string;
  base: string;
  worktreePath: string;
  reused: boolean;
  setupExecuted: boolean;
  setupFailed?: boolean;
}

function normalizePath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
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

async function detectBaseBranch(
  root: string,
  env: NodeJS.ProcessEnv,
  fetchRemote: boolean,
): Promise<string> {
  const opts = { cwd: root, env };
  async function symbolicBranch(ref: string, prefix: string): Promise<string | undefined> {
    const result = await runGit(["symbolic-ref", "--quiet", ref], opts);
    if (result.exitCode !== 0 || !result.stdout.startsWith(prefix)) return undefined;
    const name = result.stdout.trimEnd().slice(prefix.length);
    if (!isSafeBaseRef(name)) return undefined;
    const check = await runGit(["check-ref-format", "--branch", name], opts);
    return check.exitCode === 0 ? name : undefined;
  }

  const shortName = await symbolicBranch("refs/remotes/origin/HEAD", "refs/remotes/origin/") ??
    await symbolicBranch("HEAD", "refs/heads/") ?? "main";
  const origin = await runGit(["remote", "get-url", "origin"], opts);
  if (origin.exitCode === 0) {
    if (fetchRemote) {
      const fetch = await runGit(["fetch", "--", "origin", `refs/heads/${shortName}`], opts);
      if (fetch.exitCode !== 0) {
        logInfo(TASK_NAME, `警告: origin/${shortName} の取得に失敗したため、手元の参照を使用します。`);
      }
    }
    const remote = await runGit(
      ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${shortName}`],
      opts,
    );
    if (remote.exitCode === 0) {
      return `origin/${shortName}`;
    }
  }
  return shortName;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function run(options: WorktreeOptions): Promise<TaskResult<WorktreeData>> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const root = await resolveMdwRoot(cwd, env);
  const branch = options.branch?.trim() || `mdw/issue-${options.issue}`;

  const worktreePath = path.join(getWorktreeRootDir(root), `issue-${options.issue}`);

  const registered = await listRegisteredWorktrees(root, env);
  const targetNormalized = normalizePath(worktreePath);
  const existingEntry = registered.find(
    (entry) => normalizePath(entry.path) === targetNormalized,
  );

  const blocked = !existingEntry && await pathExists(worktreePath);
  const state = existingEntry ? await loadRunState(root, options.issue) : undefined;
  const base = options.base?.trim() || state?.base ||
    await detectBaseBranch(root, env, !existingEntry && !blocked);
  if (!isSafeBaseRef(base)) throw new Error("不正なベース参照です。");
  await ensureWorktreeGitignore(root);

  let reused = false;
  if (existingEntry) {
    reused = true;
    logInfo(TASK_NAME, `既存 worktree を再利用: ${worktreePath}`);
  } else if (blocked) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `作業ディレクトリが既に存在しますが、Git worktree として登録されていません: ${worktreePath}`,
      data: {
        issue: options.issue,
        branch,
        base,
        worktreePath,
        reused: false,
        setupExecuted: false,
      },
    };
  } else {
    const branchExists = await runGit(
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      { cwd: root, env },
    );
    if (branchExists.exitCode === 0) {
      await execCommandChecked("git", ["worktree", "add", "--", worktreePath, branch], {
        cwd: root,
        env,
      });
    } else {
      await execCommandChecked(
        "git",
        ["worktree", "add", "-b", branch, "--", worktreePath, base],
        { cwd: root, env },
      );
    }
    logInfo(TASK_NAME, `worktree を作成: ${worktreePath} (branch=${branch}, base=${base})`);
  }

  await updateRunState(root, options.issue, {
    branch: existingEntry?.branch ?? branch,
    base,
    worktreePath,
  });

  const mergedEnv = await loadMdwEnv(root, env);
  const setupCmd = getWorktreeSetupCmd(mergedEnv);
  if (setupCmd) {
    logInfo(TASK_NAME, `セットアップを実行: ${setupCmd}`);
    try {
      const tokens = tokenizeCommand(setupCmd);
      const setupResult = await execCommand(tokens[0], tokens.slice(1), {
        cwd: worktreePath,
        env,
      });
      if (setupResult.timedOut || setupResult.exitCode !== 0) {
        const detail =
          setupResult.stderr.trim() ||
          setupResult.stdout.trim() ||
          `exitCode=${setupResult.exitCode}`;
        return {
          task: TASK_NAME,
          status: "wait",
          reason: `worktree セットアップコマンドが失敗しました（診断のため worktree は残置）: ${detail}`,
          data: {
            issue: options.issue,
            branch: existingEntry?.branch ?? branch,
            base,
            worktreePath,
            reused,
            setupExecuted: true,
            setupFailed: true,
          },
        };
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        task: TASK_NAME,
        status: "wait",
        reason: `worktree セットアップコマンドの起動に失敗しました（診断のため worktree は残置）: ${detail}`,
        data: {
          issue: options.issue,
          branch: existingEntry?.branch ?? branch,
          base,
          worktreePath,
          reused,
          setupExecuted: true,
          setupFailed: true,
        },
      };
    }
  }

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      issue: options.issue,
      branch: existingEntry?.branch ?? branch,
      base,
      worktreePath,
      reused,
      setupExecuted: Boolean(setupCmd),
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        issue: { type: "string" },
        branch: { type: "string" },
        base: { type: "string" },
      },
      strict: true,
    });
    return run({
      issue: parseIssueNumber(values.issue),
      branch: values.branch,
      base: values.base,
    });
  });
}
