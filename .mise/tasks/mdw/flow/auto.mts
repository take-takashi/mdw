#!/usr/bin/env node
//MISE description="MDW 標準自走ワークフロー（Phase 1: worktree -> implement）"

import { parseArgs } from "node:util";
import {
  isMainModule,
  logInfo,
  parseIssueNumber,
  runCli,
  type TaskResult,
} from "../_lib/cli.mts";
import { getMaxRewrites, loadMdwEnv } from "../_lib/config.mts";
import { addIssueComment, getIssue } from "../_lib/git.mts";
import { resolveMdwRoot } from "../_lib/root.mts";
import { loadRunState, updateRunState, type RunState } from "../_lib/run-store.mts";
import { run as runImplement } from "../implement.mts";
import { HUMAN_WAIT_LABEL, run as runLabel } from "../label.mts";
import { run as runWorktree } from "../worktree.mts";

const TASK_NAME = "mdw:flow:auto";

// Phase 1 標準工程（Phase 2/3 で docs / evidence / pr / review / adversarial / merge / cleanup を接続）
export const STEPS = ["worktree", "implement"] as const;
export type StepName = (typeof STEPS)[number];

export interface FlowOptions {
  issue: number;
  from?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface FlowData {
  issue: number;
  lastStep?: StepName;
  worktreePath?: string;
  worklogPath?: string;
  alreadyCompleted?: boolean;
}

export type StartResolution =
  | { kind: "start"; index: number }
  | { kind: "completed" }
  | { kind: "unknown"; label: string };

export function toLabel(step: StepName, status: "done" | "ng"): string {
  return `mdw:${step}:${status}`;
}

export function extractProgressLabel(labels: readonly string[]): string | undefined {
  return labels.find((label) => label.startsWith("mdw:") && label !== HUMAN_WAIT_LABEL);
}

export function resolveStartIndex(
  steps: readonly string[],
  progressLabel: string | undefined,
  fromStep?: string,
): StartResolution {
  if (fromStep !== undefined && fromStep.trim().length > 0) {
    const normalized = fromStep.trim();
    const index = steps.indexOf(normalized);
    if (index < 0) {
      throw new Error(
        `--from に指定された工程が STEPS に存在しません: ${normalized}（有効値: ${steps.join(", ")}）`,
      );
    }
    return { kind: "start", index };
  }

  if (!progressLabel || progressLabel === "mdw:issue:done") {
    return { kind: "start", index: 0 };
  }

  if (progressLabel === "mdw:review:ng" || progressLabel === "mdw:adversarial:ng") {
    const implIndex = steps.indexOf("implement");
    if (implIndex < 0) {
      return { kind: "unknown", label: progressLabel };
    }
    return { kind: "start", index: implIndex };
  }

  const doneMatch = progressLabel.match(/^mdw:([^:]+):done$/);
  if (doneMatch) {
    const stepName = doneMatch[1];
    const index = steps.indexOf(stepName);
    if (index < 0) {
      return { kind: "unknown", label: progressLabel };
    }
    if (index + 1 >= steps.length) {
      return { kind: "completed" };
    }
    return { kind: "start", index: index + 1 };
  }

  return { kind: "unknown", label: progressLabel };
}

export function formatPauseComment(input: {
  issue: number;
  reachedLabel: string;
  reason: string;
  remainingPoints?: readonly string[];
}): string {
  const points =
    input.remainingPoints && input.remainingPoints.length > 0
      ? input.remainingPoints
      : [input.reason];
  const pointLines = points.map((point) => `  - ${point}`).join("\n");

  return `## 自走停止（mdw:human:wait）

- **到達工程**: \`${input.reachedLabel}\`
- **停止理由**: ${input.reason}
- **残論点**:
${pointLines}
- **参照ファイル**: \`.mdw/runs/${input.issue}/\`
- **再開手順**: 論点を解消し、Issue から \`mdw:human:wait\` ラベルを外したうえで \`mise run mdw:flow:auto --issue ${input.issue}\` を再実行してください。
`;
}

async function executeStep(
  step: StepName,
  issue: number,
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<TaskResult> {
  switch (step) {
    case "worktree":
      // 1. 作業用 worktree とブランチを準備する
      return runWorktree({ issue, cwd: root, env });
    case "implement":
      // 2. worktree 内で実装・テストを行い、作業メモ（worklog.md）を保存する
      return runImplement({ issue, cwd: root, env });
  }
}

async function pauseWithHumanWait(
  root: string,
  issue: number,
  reachedLabel: string,
  reason: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await updateRunState(root, issue, { pausedAt: new Date().toISOString() });
  await runLabel({ issue, wait: true, cwd: root, env });
  await addIssueComment(
    issue,
    formatPauseComment({
      issue,
      reachedLabel,
      reason,
    }),
    { cwd: root, env },
  );
}

export async function run(options: FlowOptions): Promise<TaskResult<FlowData>> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const root = await resolveMdwRoot(cwd, env);
  const issueInfo = await getIssue(options.issue, { cwd: root, env });

  if (issueInfo.labels.includes(HUMAN_WAIT_LABEL)) {
    logInfo(TASK_NAME, `#${options.issue} に ${HUMAN_WAIT_LABEL} が付与されているため停止します`);
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `${HUMAN_WAIT_LABEL} が付与されています。論点解消後にラベルを外して再実行してください。`,
      data: { issue: options.issue },
    };
  }

  let state: RunState =
    (await loadRunState(root, options.issue)) ?? {
      issue: options.issue,
      rewriteCount: 0,
      updatedAt: new Date().toISOString(),
    };

  if (state.pausedAt) {
    logInfo(TASK_NAME, `#${options.issue} の再開を検知: rewriteCount を 0 にリセットします`);
    state = await updateRunState(root, options.issue, {
      rewriteCount: 0,
      pausedAt: undefined,
    });
  }

  let currentProgressLabel = extractProgressLabel(issueInfo.labels);
  const resolution = resolveStartIndex(STEPS, currentProgressLabel, options.from);

  if (resolution.kind === "unknown") {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `未知の進行ラベル ${resolution.label} のため推測再開しません。--from <step> を明示してください。`,
      data: { issue: options.issue },
    };
  }

  if (resolution.kind === "completed") {
    logInfo(TASK_NAME, `#${options.issue} は全工程完了済みです`);
    return {
      task: TASK_NAME,
      status: "done",
      data: {
        issue: options.issue,
        lastStep: STEPS[STEPS.length - 1],
        alreadyCompleted: true,
        ...(state.worktreePath ? { worktreePath: state.worktreePath } : {}),
      },
    };
  }

  const mergedEnv = await loadMdwEnv(root, env);
  const maxRewrites = getMaxRewrites(mergedEnv);
  let index = resolution.index;
  let lastStep: StepName | undefined;
  let lastWorktreePath = state.worktreePath;
  let lastWorklogPath: string | undefined;

  while (index < STEPS.length) {
    const step = STEPS[index];
    logInfo(TASK_NAME, `#${options.issue} 工程開始: ${step}`);

    let result: TaskResult;
    try {
      result = await executeStep(step, options.issue, root, env);
    } catch (error) {
      result = {
        task: `mdw:${step}`,
        status: "wait",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    if (result.status === "wait") {
      const reason = result.reason ?? `${step} で停止しました。`;
      await pauseWithHumanWait(
        root,
        options.issue,
        currentProgressLabel ?? "なし",
        reason,
        env,
      );
      return {
        task: TASK_NAME,
        status: "wait",
        reason,
        data: {
          issue: options.issue,
          lastStep: step,
          ...(lastWorktreePath ? { worktreePath: lastWorktreePath } : {}),
        },
      };
    }

    if (result.status === "ng") {
      const ngLabel = toLabel(step, "ng");
      await runLabel({ issue: options.issue, set: ngLabel, cwd: root, env });
      currentProgressLabel = ngLabel;

      const latestState = (await loadRunState(root, options.issue)) ?? state;
      if (latestState.rewriteCount >= maxRewrites) {
        const reason = `書き直し上限（${maxRewrites} 回）に到達: ${result.reason ?? ""}`.trim();
        await pauseWithHumanWait(root, options.issue, ngLabel, reason, env);
        return {
          task: TASK_NAME,
          status: "wait",
          reason,
          data: {
            issue: options.issue,
            lastStep: step,
            ...(lastWorktreePath ? { worktreePath: lastWorktreePath } : {}),
          },
        };
      }

      state = await updateRunState(root, options.issue, {
        rewriteCount: latestState.rewriteCount + 1,
      });
      index = STEPS.indexOf("implement");
      continue;
    }

    if (result.data && typeof result.data.worktreePath === "string") {
      lastWorktreePath = result.data.worktreePath;
    }
    if (result.data && typeof result.data.worklogPath === "string") {
      lastWorklogPath = result.data.worklogPath;
    }

    const doneLabel = toLabel(step, "done");
    await runLabel({ issue: options.issue, set: doneLabel, cwd: root, env });
    currentProgressLabel = doneLabel;
    lastStep = step;
    index += 1;
  }

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      issue: options.issue,
      ...(lastStep ? { lastStep } : {}),
      ...(lastWorktreePath ? { worktreePath: lastWorktreePath } : {}),
      ...(lastWorklogPath ? { worklogPath: lastWorklogPath } : {}),
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        issue: { type: "string" },
        from: { type: "string" },
      },
      strict: true,
    });
    return run({
      issue: parseIssueNumber(values.issue),
      from: values.from,
    });
  });
}
