import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getIssueRunDir, getRunsRootDir, getWorktreeRootDir } from "./root.mts";

export interface RunState {
  issue: number;
  branch?: string;
  base?: string;
  worktreePath?: string;
  prNumber?: number;
  prUrl?: string;
  rewriteCount: number;
  pausedAt?: string;
  updatedAt: string;
}

export type RunStatePatch = Partial<Omit<RunState, "issue" | "updatedAt">>;

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

async function ensureSelfGitignore(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const gitignorePath = path.join(dir, ".gitignore");
  try {
    await writeFile(gitignorePath, "*\n", { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (!isAlreadyExistsError(error)) {
      throw error;
    }
  }
}

export async function ensureRunsGitignore(root: string): Promise<string> {
  const runsRoot = getRunsRootDir(root);
  await ensureSelfGitignore(runsRoot);
  return path.join(runsRoot, ".gitignore");
}

export async function ensureWorktreeGitignore(root: string): Promise<string> {
  const worktreeRoot = getWorktreeRootDir(root);
  await ensureSelfGitignore(worktreeRoot);
  return path.join(worktreeRoot, ".gitignore");
}

export async function ensureIssueRunDir(root: string, issue: number): Promise<string> {
  await ensureRunsGitignore(root);
  const issueDir = getIssueRunDir(root, issue);
  await mkdir(issueDir, { recursive: true });
  return issueDir;
}

function resolveRunFilePath(root: string, issue: number, relativeName: string): string {
  const issueDir = getIssueRunDir(root, issue);
  const resolved = path.resolve(issueDir, relativeName);
  if (!resolved.startsWith(`${issueDir}${path.sep}`)) {
    throw new Error(`実行成果物パスが .mdw/runs/${issue}/ の外を指しています: ${relativeName}`);
  }
  return resolved;
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, filePath);
}

export async function readRunText(
  root: string,
  issue: number,
  fileName: string,
): Promise<string | undefined> {
  const filePath = resolveRunFilePath(root, issue, fileName);
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) {
      return undefined;
    }
    throw error;
  }
}

export async function writeRunText(
  root: string,
  issue: number,
  fileName: string,
  content: string,
): Promise<string> {
  await ensureIssueRunDir(root, issue);
  const filePath = resolveRunFilePath(root, issue, fileName);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeAtomic(filePath, content);
  return filePath;
}

export async function readRunJson<T>(
  root: string,
  issue: number,
  fileName: string,
): Promise<T | undefined> {
  const raw = await readRunText(root, issue, fileName);
  if (raw === undefined) {
    return undefined;
  }
  return JSON.parse(raw) as T;
}

export async function writeRunJson(
  root: string,
  issue: number,
  fileName: string,
  value: unknown,
): Promise<string> {
  return writeRunText(root, issue, fileName, `${JSON.stringify(value, null, 2)}\n`);
}

export async function deleteRunFile(
  root: string,
  issue: number,
  fileName: string,
): Promise<void> {
  const filePath = resolveRunFilePath(root, issue, fileName);
  await rm(filePath, { force: true });
}

export async function loadRunState(
  root: string,
  issue: number,
): Promise<RunState | undefined> {
  return readRunJson<RunState>(root, issue, "state.json");
}

export async function saveRunState(root: string, state: RunState): Promise<RunState> {
  const next: RunState = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  await writeRunJson(root, state.issue, "state.json", next);
  return next;
}

export async function updateRunState(
  root: string,
  issue: number,
  patch: RunStatePatch,
): Promise<RunState> {
  const current = (await loadRunState(root, issue)) ?? {
    issue,
    rewriteCount: 0,
    updatedAt: new Date().toISOString(),
  };
  const next: RunState = { ...current };
  for (const key of Object.keys(patch) as Array<keyof RunStatePatch>) {
    const value = patch[key];
    if (value === undefined) {
      delete next[key];
    } else {
      (next as Record<string, unknown>)[key] = value;
    }
  }
  return saveRunState(root, next);
}
