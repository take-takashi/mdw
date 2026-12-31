#!/usr/bin/env node
//MISE description="壁打ちプロンプト出力またはテンプレート準拠の GitHub Issue 起票（mdw:issue:done 付与）"

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  exitCodeForStatus,
  isMainModule,
  logError,
  logInfo,
  printTaskResult,
  type TaskResult,
} from "../_lib/cli.mts";
import { loadPromptFile, readIntentDoc } from "../_lib/context.mts";
import { createIssue } from "../_lib/git.mts";
import { resolveMdwRoot } from "../_lib/root.mts";

const TASK_NAME = "mdw:issue:new";
export const ISSUE_DONE_LABEL = "mdw:issue:done";

export interface IssueNewOptions {
  promptOnly?: boolean;
  topic?: string;
  title?: string;
  body?: string;
  bodyFile?: string;
  labels?: readonly string[];
  dryRun?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface IssueNewPromptData {
  mode: "prompt";
  prompt: string;
}

export interface IssueNewCreateData {
  mode: "create";
  dryRun: boolean;
  title: string;
  labels: string[];
  body?: string;
  number?: number;
  url?: string;
}

export type IssueNewData = IssueNewPromptData | IssueNewCreateData;

async function resolveRootFallback(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    return await resolveMdwRoot(cwd, env);
  } catch {
    return path.resolve(cwd);
  }
}

export function validateIssueBodyTemplate(body: string): void {
  const requiredHeadings = ["## 目的", "## 受け入れ条件"];
  const missing = requiredHeadings.filter((heading) => !body.includes(heading));
  if (missing.length > 0) {
    throw new Error(
      `Issue 本文が mdw-templates.md §1 の必須見出しを満たしていません（不足: ${missing.join(", ")}）。`,
    );
  }
}

async function resolveIssueBody(options: IssueNewOptions, cwd: string): Promise<string> {
  if (options.body !== undefined) {
    return options.body;
  }
  if (options.bodyFile === "-") {
    return readFileSync(0, "utf8");
  }
  if (options.bodyFile) {
    return readFile(path.resolve(cwd, options.bodyFile), "utf8");
  }
  throw new Error("--title 指定時は --body または --body-file を指定してください。");
}

export async function run(options: IssueNewOptions = {}): Promise<TaskResult<IssueNewData>> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const root = await resolveRootFallback(cwd, env);

  if (options.promptOnly || !options.title || options.title.trim().length === 0) {
    const guide = (await loadPromptFile(root, "issue-new.md")).trim();
    const intentDoc = await readIntentDoc(undefined, root);
    const sections: string[] = [guide];
    if (intentDoc && intentDoc.trim().length > 0) {
      sections.push(`## 参考: docs/intent.md\n\n${intentDoc.trim()}`);
    }
    if (options.topic && options.topic.trim().length > 0) {
      sections.push(`## 起票テーマ\n\n${options.topic.trim()}`);
    }
    return {
      task: TASK_NAME,
      status: "done",
      data: {
        mode: "prompt",
        prompt: `${sections.join("\n\n---\n\n")}\n`,
      },
    };
  }

  const title = options.title.trim();
  const body = (await resolveIssueBody(options, cwd)).trim();
  if (!body) {
    throw new Error("Issue 本文が空です。");
  }
  validateIssueBodyTemplate(body);

  const labels = [
    ...new Set([
      ...(options.labels ?? []).map((label) => label.trim()).filter(Boolean),
      ISSUE_DONE_LABEL,
    ]),
  ];

  if (options.dryRun) {
    logInfo(TASK_NAME, `[dry-run] Issue 起票をシミュレート: ${title} (${labels.join(", ")})`);
    return {
      task: TASK_NAME,
      status: "done",
      data: {
        mode: "create",
        dryRun: true,
        title,
        labels,
        body,
      },
    };
  }

  const created = await createIssue({ title, body, labels }, { cwd: root, env });
  logInfo(TASK_NAME, `Issue を作成: #${created.number} (${created.url})`);

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      mode: "create",
      dryRun: false,
      title,
      labels,
      number: created.number,
      url: created.url,
    },
  };
}

if (isMainModule(import.meta)) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        prompt: { type: "boolean", default: false },
        title: { type: "string" },
        body: { type: "string" },
        "body-file": { type: "string" },
        label: { type: "string", multiple: true },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
    const topic = positionals.length > 0 ? positionals.join(" ") : undefined;
    const result = await run({
      promptOnly: values.prompt,
      topic,
      title: values.title,
      body: values.body,
      bodyFile: values["body-file"],
      labels: values.label,
      dryRun: values["dry-run"],
    });
    if (result.data?.mode === "prompt" && !values.json) {
      process.stdout.write(result.data.prompt);
    } else {
      printTaskResult(result);
    }
    process.exitCode = exitCodeForStatus(result.status);
  } catch (error) {
    logError(TASK_NAME, error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
