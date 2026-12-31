#!/usr/bin/env node
//MISE description="確定差分と作業メモ・テスト結果から根拠一式（evidence.md）を作成する"

import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { invokeAgent, tokenizeCommand } from "./_lib/agent-client.mts";
import {
  isMainModule,
  logInfo,
  parseIssueNumber,
  runCli,
  type TaskResult,
} from "./_lib/cli.mts";
import { loadMdwEnv } from "./_lib/config.mts";
import {
  assembleThreeLayerPrompt,
  loadPromptFile,
  writeSharedContextSnapshot,
} from "./_lib/context.mts";
import { execCommand, getIssue } from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";
import { loadRunState, readRunText, writeRunText } from "./_lib/run-store.mts";

const TASK_NAME = "mdw:evidence";

export interface EvidenceOptions {
  issue: number;
  testCmd?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface EvidenceData {
  issue: number;
  worktreePath: string;
  evidencePath: string;
  sharedContextPath: string;
  truncated: boolean;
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

export async function run(options: EvidenceOptions): Promise<TaskResult<EvidenceData>> {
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
  const baseRef = state.base ?? "main";

  // Snapshot finalized Layer 2 once before evaluation tasks (evidence -> review -> adversarial).
  const snapshot = await writeSharedContextSnapshot(
    root,
    options.issue,
    state.worktreePath,
    baseRef,
    issueInfo,
    env,
  );
  logInfo(TASK_NAME, `共有文脈スナップショットを保存: ${snapshot.path}`);

  const mergedEnv = await loadMdwEnv(root, env);
  const testCmd = options.testCmd?.trim() || mergedEnv.MDW_TEST_CMD?.trim();
  let testOutputSection: string | undefined;

  if (testCmd) {
    logInfo(TASK_NAME, `テストコマンドを実行: ${testCmd}`);
    const tokens = tokenizeCommand(testCmd);
    const testResult = await execCommand(tokens[0], tokens.slice(1), {
      cwd: state.worktreePath,
      env,
    });
    const combined = [testResult.stdout.trim(), testResult.stderr.trim()]
      .filter((part) => part.length > 0)
      .join("\n");
    testOutputSection = [
      `## テスト実行結果`,
      `- コマンド: \`${testCmd}\``,
      `- 終了コード: ${testResult.exitCode}${testResult.timedOut ? " (timeout)" : ""}`,
      combined ? `\`\`\`text\n${combined}\n\`\`\`` : "（出力なし）",
    ].join("\n\n");
  }

  const commonPrompt = await loadPromptFile(root, "common.md");
  const evidencePrompt = await loadPromptFile(root, "evidence.md");
  const worklog = await readRunText(root, options.issue, "worklog.md");

  const layer3Sections: string[] = [evidencePrompt.trim()];
  if (testOutputSection) {
    layer3Sections.push(testOutputSection);
  }
  if (worklog && worklog.trim().length > 0) {
    layer3Sections.push(`## 作業メモ（worklog.md）\n\n${worklog.trim()}`);
  }
  if (snapshot.meta.truncated) {
    layer3Sections.push(
      `## 差分切り詰めメタ情報\n\n共有 diff が上限 ${snapshot.meta.maxBytes} バイトを超過したため一部切り詰められています（全 ${snapshot.meta.totalBytes} バイト）。未確認・一部省略ファイル: ${snapshot.meta.truncatedFiles.join(", ")}。必ず「妥協点・未確認点」に記載してください。`,
    );
  }

  const prompt = assembleThreeLayerPrompt(
    commonPrompt,
    snapshot.content,
    layer3Sections.join("\n\n"),
  );

  logInfo(TASK_NAME, `AI CLI を起動 (role=evidence, cwd=${state.worktreePath})`);
  const agentResult = await invokeAgent({
    role: "evidence",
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
      reason: "AI CLI（evidence）の標準出力が空でした。",
    };
  }

  if (/^MDW_STATUS:\s*WAIT\b/m.test(output)) {
    const reasonMatch = output.match(/^MDW_REASON:\s*(.+)$/m);
    const reason = reasonMatch?.[1]?.trim() || "根拠一式作成で判断不能のため停止を要求しました。";
    return {
      task: TASK_NAME,
      status: "wait",
      reason,
      data: {
        issue: options.issue,
        worktreePath: state.worktreePath,
        evidencePath: "",
        sharedContextPath: snapshot.path,
        truncated: snapshot.meta.truncated,
        provider: agentResult.config.provider,
      },
    };
  }

  const evidencePath = await writeRunText(root, options.issue, "evidence.md", `${output}\n`);
  logInfo(TASK_NAME, `根拠一式を保存: ${evidencePath}`);

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      issue: options.issue,
      worktreePath: state.worktreePath,
      evidencePath,
      sharedContextPath: snapshot.path,
      truncated: snapshot.meta.truncated,
      provider: agentResult.config.provider,
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        issue: { type: "string" },
        "test-cmd": { type: "string" },
      },
      strict: true,
    });
    return run({
      issue: parseIssueNumber(values.issue),
      testCmd: values["test-cmd"],
    });
  });
}
