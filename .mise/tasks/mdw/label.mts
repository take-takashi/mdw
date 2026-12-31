#!/usr/bin/env node
//MISE description="GitHub Issue の mdw:* 進行ラベルと mdw:human:wait を更新する"

import { parseArgs } from "node:util";
import {
  isMainModule,
  logInfo,
  parseIssueNumber,
  runCli,
  type TaskResult,
} from "./_lib/cli.mts";
import { ensureLabelExists, execCommandChecked, getIssue } from "./_lib/git.mts";

const TASK_NAME = "mdw:label";
export const HUMAN_WAIT_LABEL = "mdw:human:wait";

export interface LabelOptions {
  issue: number;
  set?: string;
  wait?: boolean;
  clearWait?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface LabelData {
  issue: number;
  added: string[];
  removed: string[];
  labels: string[];
}

export async function run(options: LabelOptions): Promise<TaskResult<LabelData>> {
  const modes = [
    options.set !== undefined ? "set" : undefined,
    options.wait ? "wait" : undefined,
    options.clearWait ? "clear-wait" : undefined,
  ].filter((mode): mode is string => mode !== undefined);

  if (modes.length !== 1) {
    throw new Error("--set / --wait / --clear-wait のいずれか 1 つだけ指定してください。");
  }

  const target = options.set?.trim();
  if (options.set !== undefined) {
    if (!target || !target.startsWith("mdw:") || target.length <= 4) {
      throw new Error(`--set には mdw:* 形式のラベルを指定してください: ${options.set}`);
    }
    if (target === HUMAN_WAIT_LABEL) {
      throw new Error(`${HUMAN_WAIT_LABEL} の付与には --wait を使用してください。`);
    }
  }

  const execOpts = { cwd: options.cwd, env: options.env };
  const issueInfo = await getIssue(options.issue, execOpts);
  const currentLabels = issueInfo.labels;
  const toRemove: string[] = [];
  const toAdd: string[] = [];

  if (target) {
    for (const existing of currentLabels) {
      if (
        existing.startsWith("mdw:") &&
        existing !== HUMAN_WAIT_LABEL &&
        existing !== target
      ) {
        toRemove.push(existing);
      }
    }
    if (!currentLabels.includes(target)) {
      await ensureLabelExists(target, execOpts);
      toAdd.push(target);
    }
  } else if (options.wait) {
    if (!currentLabels.includes(HUMAN_WAIT_LABEL)) {
      await ensureLabelExists(HUMAN_WAIT_LABEL, execOpts);
      toAdd.push(HUMAN_WAIT_LABEL);
    }
  } else if (options.clearWait) {
    if (currentLabels.includes(HUMAN_WAIT_LABEL)) {
      toRemove.push(HUMAN_WAIT_LABEL);
    }
  }

  if (toAdd.length > 0 || toRemove.length > 0) {
    const args = ["issue", "edit", String(options.issue)];
    if (toAdd.length > 0) {
      args.push("--add-label", toAdd.join(","));
    }
    if (toRemove.length > 0) {
      args.push("--remove-label", toRemove.join(","));
    }
    await execCommandChecked("gh", args, execOpts);
    logInfo(
      TASK_NAME,
      `#${options.issue} ラベル更新: +[${toAdd.join(", ")}] -[${toRemove.join(", ")}]`,
    );
  } else {
    logInfo(TASK_NAME, `#${options.issue} ラベル変更なし`);
  }

  const nextLabels = [
    ...currentLabels.filter((label) => !toRemove.includes(label)),
    ...toAdd.filter((label) => !currentLabels.includes(label)),
  ];

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      issue: options.issue,
      added: toAdd,
      removed: toRemove,
      labels: nextLabels,
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        issue: { type: "string" },
        set: { type: "string" },
        wait: { type: "boolean", default: false },
        "clear-wait": { type: "boolean", default: false },
      },
      strict: true,
    });
    return run({
      issue: parseIssueNumber(values.issue),
      set: values.set,
      wait: values.wait,
      clearWait: values["clear-wait"],
    });
  });
}
