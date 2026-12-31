import path from "node:path";
import { runGit } from "./git.mts";

export async function resolveMdwRoot(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const override = env.MDW_ROOT?.trim();
  if (override) {
    return path.resolve(cwd, override);
  }

  const worktreeList = await runGit(["worktree", "list", "--porcelain"], { cwd, env });
  if (worktreeList.exitCode === 0) {
    const firstLine = worktreeList.stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith("worktree "));
    if (firstLine) {
      const worktreePath = firstLine.slice("worktree ".length).trim();
      if (worktreePath) {
        return path.resolve(worktreePath);
      }
    }
  }

  const commonDirResult = await runGit(["rev-parse", "--git-common-dir"], { cwd, env });
  if (commonDirResult.exitCode === 0) {
    const commonDir = commonDirResult.stdout.trim();
    if (commonDir) {
      return path.dirname(path.resolve(cwd, commonDir));
    }
  }

  throw new Error(
    `親リポジトリ root を解決できませんでした (cwd=${cwd})。Git リポジトリ内で実行するか MDW_ROOT を指定してください。`,
  );
}

export function getMdwDir(root: string): string {
  return path.join(root, ".mdw");
}

export function getRunsRootDir(root: string): string {
  return path.join(getMdwDir(root), "runs");
}

export function getIssueRunDir(root: string, issue: number): string {
  if (!Number.isSafeInteger(issue) || issue <= 0) {
    throw new Error(`不正な Issue 番号です: ${issue}`);
  }
  return path.join(getRunsRootDir(root), String(issue));
}

export function getWorktreeRootDir(root: string): string {
  return path.join(root, ".worktree");
}

export function getMdwTasksDir(root: string): string {
  return path.join(root, ".mise", "tasks", "mdw");
}

export function getPromptsDir(root: string): string {
  return path.join(getMdwTasksDir(root), "prompts");
}
