#!/usr/bin/env node
//MISE description="docs/intent.md 作成・更新用のプロンプト手順を出力する"

import { access } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  exitCodeForStatus,
  isMainModule,
  logError,
  printTaskResult,
  type TaskResult,
} from "./_lib/cli.mts";
import { loadPromptFile } from "./_lib/context.mts";
import { resolveMdwRoot } from "./_lib/root.mts";

const TASK_NAME = "mdw:intent";

export interface IntentOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface IntentData {
  prompt: string;
  intentPath: string;
  exists: boolean;
}

async function resolveRootFallback(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    return await resolveMdwRoot(cwd, env);
  } catch {
    return path.resolve(cwd);
  }
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function run(options: IntentOptions = {}): Promise<TaskResult<IntentData>> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const root = await resolveRootFallback(cwd, env);
  const intentPath = path.join(root, "docs", "intent.md");
  const exists = await fileExists(intentPath);
  const guide = (await loadPromptFile(root, "intent.md")).trim();

  const statusLine = exists
    ? `対象ファイル: \`docs/intent.md\`（既存ファイルあり: 内容を確認して更新してください）`
    : `対象ファイル: \`docs/intent.md\`（未作成: 新規作成してください）`;

  const prompt = `${guide}\n\n---\n\n${statusLine}\n`;

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      prompt,
      intentPath,
      exists,
    },
  };
}

if (isMainModule(import.meta)) {
  try {
    const { values } = parseArgs({
      options: {
        json: { type: "boolean", default: false },
      },
      strict: true,
    });
    const result = await run();
    if (values.json) {
      printTaskResult(result);
    } else {
      process.stdout.write(result.data!.prompt);
    }
    process.exitCode = exitCodeForStatus(result.status);
  } catch (error) {
    logError(TASK_NAME, error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
