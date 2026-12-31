#!/usr/bin/env node
//MISE description="AI CLI を呼び出して対象 worktree 内の実装と作業メモ保存を行う"

import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { invokeAgent } from "./_lib/agent-client.mts";
import {
  isMainModule,
  logInfo,
  parseIssueNumber,
  runCli,
  type TaskResult,
} from "./_lib/cli.mts";
import {
  assembleThreeLayerPrompt,
  buildLayer2Context,
  loadPromptFile,
  readIntentDoc,
} from "./_lib/context.mts";
import { getIssue } from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";
import { loadRunState, readRunText, writeRunText } from "./_lib/run-store.mts";

const TASK_NAME = "mdw:implement";

export interface ImplementOptions {
  issue: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ImplementData {
  issue: number;
  worktreePath: string;
  worklogPath: string;
  provider: string;
}

async function directoryExists(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

export function buildImplementPrompt(input: {
  commonPrompt: string;
  implementPrompt: string;
  intentDoc?: string;
  issueNumber: number;
  issueTitle: string;
  issueBody: string;
  existingWorklog?: string;
  reviewJson?: string;
  adversarialJson?: string;
}): string {
  const layer2 = buildLayer2Context({
    intentDoc: input.intentDoc,
    issue: {
      number: input.issueNumber,
      title: input.issueTitle,
      body: input.issueBody,
    },
  });

  const layer3Sections: string[] = [input.implementPrompt.trim()];
  if (input.existingWorklog && input.existingWorklog.trim().length > 0) {
    layer3Sections.push(
      `## 既存の作業メモ（worklog.md）\n\n${input.existingWorklog.trim()}`,
    );
  }
  if (input.reviewJson && input.reviewJson.trim().length > 0) {
    layer3Sections.push(
      `## 並列レビュー指摘（review.json）\n\n\`\`\`json\n${input.reviewJson.trim()}\n\`\`\``,
    );
  }
  if (input.adversarialJson && input.adversarialJson.trim().length > 0) {
    layer3Sections.push(
      `## 敵対レビュー指摘（adversarial.json）\n\n\`\`\`json\n${input.adversarialJson.trim()}\n\`\`\``,
    );
  }

  return assembleThreeLayerPrompt(
    input.commonPrompt,
    layer2,
    layer3Sections.join("\n\n"),
  );
}

function shouldAttachFeedbackJson(raw: string | undefined): boolean {
  if (!raw || raw.trim().length === 0) {
    return false;
  }
  try {
    const parsed = JSON.parse(raw) as { verdict?: unknown };
    return parsed.verdict === "ng";
  } catch {
    return true;
  }
}

export async function run(options: ImplementOptions): Promise<TaskResult<ImplementData>> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const root = await resolveMdwRoot(cwd, env);
  const state = await loadRunState(root, options.issue);

  if (!state?.worktreePath || !(await directoryExists(state.worktreePath))) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `Issue #${options.issue} の作業用 worktree が見つかりません。先に mdw:worktree を実行してください。`,
    };
  }

  const issueInfo = await getIssue(options.issue, { cwd: root, env });
  const commonPrompt = await loadPromptFile(root, "common.md");
  const implementPrompt = await loadPromptFile(root, "implement.md");
  const intentDoc = await readIntentDoc(state.worktreePath, root);
  const existingWorklog = await readRunText(root, options.issue, "worklog.md");
  const rawReviewJson = await readRunText(root, options.issue, "review.json");
  const rawAdversarialJson = await readRunText(root, options.issue, "adversarial.json");
  const reviewJson = shouldAttachFeedbackJson(rawReviewJson) ? rawReviewJson : undefined;
  const adversarialJson = shouldAttachFeedbackJson(rawAdversarialJson)
    ? rawAdversarialJson
    : undefined;

  const prompt = buildImplementPrompt({
    commonPrompt,
    implementPrompt,
    intentDoc,
    issueNumber: issueInfo.number,
    issueTitle: issueInfo.title,
    issueBody: issueInfo.body,
    existingWorklog,
    reviewJson,
    adversarialJson,
  });

  logInfo(TASK_NAME, `AI CLI を起動 (role=implement, cwd=${state.worktreePath})`);
  const agentResult = await invokeAgent({
    role: "implement",
    prompt,
    cwd: state.worktreePath,
    root,
    env,
  });

  const output = agentResult.stdout.trim();
  if (!output) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: "AI CLI の標準出力が空でした（worklog.md を保存できません）。",
    };
  }

  const worklogPath = await writeRunText(root, options.issue, "worklog.md", `${output}\n`);
  logInfo(TASK_NAME, `作業メモを保存: ${worklogPath}`);

  if (/^MDW_STATUS:\s*WAIT\b/m.test(output)) {
    const reasonMatch = output.match(/^MDW_REASON:\s*(.+)$/m);
    const reason = reasonMatch?.[1]?.trim() || "AI が判断不能のため停止を要求しました。";
    return {
      task: TASK_NAME,
      status: "wait",
      reason,
      data: {
        issue: options.issue,
        worktreePath: state.worktreePath,
        worklogPath,
        provider: agentResult.config.provider,
      },
    };
  }

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      issue: options.issue,
      worktreePath: state.worktreePath,
      worklogPath,
      provider: agentResult.config.provider,
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        issue: { type: "string" },
      },
      strict: true,
    });
    return run({
      issue: parseIssueNumber(values.issue),
    });
  });
}
