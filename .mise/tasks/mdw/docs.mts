#!/usr/bin/env node
//MISE description="実装結果と作業メモから事実ベースでドキュメントを更新する"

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
import { getDiffMaxBytes, loadMdwEnv } from "./_lib/config.mts";
import {
  assembleThreeLayerPrompt,
  buildLayer2Context,
  collectUnifiedDiff,
  loadPromptFile,
  readIntentDoc,
} from "./_lib/context.mts";
import { getIssue } from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";
import { loadRunState, readRunText } from "./_lib/run-store.mts";

const TASK_NAME = "mdw:docs";

export interface DocsOptions {
  issue: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface DocsData {
  issue: number;
  worktreePath: string;
  provider: string;
  summary: string;
}

async function directoryExists(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

export async function run(options: DocsOptions): Promise<TaskResult<DocsData>> {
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
  const mergedEnv = await loadMdwEnv(root, env);
  const diffMaxBytes = getDiffMaxBytes(mergedEnv);
  const baseRef = state.base ?? "main";

  const commonPrompt = await loadPromptFile(root, "common.md");
  const docsPrompt = await loadPromptFile(root, "docs.md");
  const intentDoc = await readIntentDoc(state.worktreePath, root);
  const diff = await collectUnifiedDiff(state.worktreePath, baseRef, diffMaxBytes, env);
  const worklog = await readRunText(root, options.issue, "worklog.md");

  const layer2 = buildLayer2Context({
    intentDoc,
    issue: issueInfo,
    diff,
  });

  const layer3Sections: string[] = [docsPrompt.trim()];
  if (worklog && worklog.trim().length > 0) {
    layer3Sections.push(`## 作業メモ（worklog.md）\n\n${worklog.trim()}`);
  }
  if (diff.truncated) {
    layer3Sections.push(
      `## 差分切り詰め通知\n\n上限 ${diff.maxBytes} バイトを超過したため一部差分が省略されています（対象: ${diff.truncatedFiles.join(", ")}）。必要なら worktree 内の実ファイルを確認してください。`,
    );
  }

  const prompt = assembleThreeLayerPrompt(
    commonPrompt,
    layer2,
    layer3Sections.join("\n\n"),
  );

  logInfo(TASK_NAME, `AI CLI を起動 (role=docs, cwd=${state.worktreePath})`);
  const agentResult = await invokeAgent({
    role: "docs",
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
      reason: "AI CLI（docs）の標準出力が空でした。",
    };
  }

  if (/^MDW_STATUS:\s*WAIT\b/m.test(output)) {
    const reasonMatch = output.match(/^MDW_REASON:\s*(.+)$/m);
    const reason = reasonMatch?.[1]?.trim() || "docs 更新で判断不能のため停止を要求しました。";
    return {
      task: TASK_NAME,
      status: "wait",
      reason,
      data: {
        issue: options.issue,
        worktreePath: state.worktreePath,
        provider: agentResult.config.provider,
        summary: output,
      },
    };
  }

  logInfo(TASK_NAME, `#${options.issue} docs 更新完了`);
  return {
    task: TASK_NAME,
    status: "done",
    data: {
      issue: options.issue,
      worktreePath: state.worktreePath,
      provider: agentResult.config.provider,
      summary: output,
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
