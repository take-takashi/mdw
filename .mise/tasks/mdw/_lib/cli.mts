import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type TaskStatus = "done" | "ng" | "wait";

export interface TaskResult<T = Record<string, unknown>> {
  task: string;
  status: TaskStatus;
  reason?: string;
  data?: T;
}

export function exitCodeForStatus(status: TaskStatus): number {
  switch (status) {
    case "done":
      return 0;
    case "ng":
      return 10;
    case "wait":
      return 20;
  }
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function isMainModule(meta: ImportMeta): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const modulePath = safeRealpath(fileURLToPath(meta.url));
  const entryPath = safeRealpath(entry);
  return modulePath === entryPath;
}

export function logInfo(task: string, message: string): void {
  process.stderr.write(`[${task}] ${message}\n`);
}

export function logError(task: string, message: string): void {
  process.stderr.write(`[${task}] ERROR: ${message}\n`);
}

export function printTaskResult<T>(result: TaskResult<T>): void {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

export function parseIssueNumber(raw: string | undefined): number {
  if (!raw) {
    throw new Error("--issue <number> を指定してください。");
  }
  const trimmed = raw.trim().replace(/^#/, "");
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(`不正な Issue 番号です: ${raw}`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`不正な Issue 番号です: ${raw}`);
  }
  return parsed;
}

export async function runCli<T>(
  task: string,
  handler: () => Promise<TaskResult<T>>,
): Promise<void> {
  try {
    const result = await handler();
    printTaskResult(result);
    process.exitCode = exitCodeForStatus(result.status);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logError(task, message);
    process.exitCode = 1;
  }
}
