#!/usr/bin/env node
//MISE description="根拠一式と作業メモで目的達成を反証検証し、判定と理由を PR コメントへ投稿する"

import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { invokeAgent, parseAgentJson } from "./_lib/agent-client.mts";
import {
  isMainModule,
  logInfo,
  parseIssueNumber,
  runCli,
  type TaskResult,
  type TaskStatus,
} from "./_lib/cli.mts";
import {
  assembleThreeLayerPrompt,
  ensureSharedContextSnapshot,
  loadPromptFile,
} from "./_lib/context.mts";
import { addPrComment, findPrByBranch, getIssue } from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";
import { loadRunState, readRunText, writeRunJson } from "./_lib/run-store.mts";

const TASK_NAME = "mdw:adversarial";

export interface AdversarialChecks {
  missingAcceptanceCriteria: string;
  outOfScopeDrift: string;
  testentCoverage: string;
  compromiseAcceptability: string;
}

export interface AdversarialReport {
  issue: number;
  verdict: TaskStatus;
  rationale: string;
  checks: AdversarialChecks;
  findings: string[];
  limitations: string[];
  provider?: string;
}

export interface AdversarialOptions {
  issue: number;
  prNumber?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AdversarialData {
  issue: number;
  adversarialPath: string;
  verdict: TaskStatus;
  rationale: string;
  prNumber?: number;
  prCommented: boolean;
  provider?: string;
}

async function directoryExists(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry.length > 0);
}

export function formatAdversarialComment(report: AdversarialReport): string {
  const verdictLabel = report.verdict === "done" ? "PASS" : "NG";
  const lines: string[] = [
    `## 敵対レビュー結果: ${verdictLabel}`,
    "",
    `- **結論（通過理由 / 差し戻し理由）**: ${report.rationale}`,
    "",
    "### 反証チェック",
    `- 受け入れ条件の抜け: ${report.checks.missingAcceptanceCriteria}`,
    `- スコープ外への逸脱: ${report.checks.outOfScopeDrift}`,
    `- テスト観点（testent）の網羅: ${report.checks.testentCoverage}`,
    `- 妥協点・未確認点の許容可否: ${report.checks.compromiseAcceptability}`,
  ];

  if (report.limitations.length > 0) {
    lines.push(`- 未確認・制限事項: ${report.limitations.join(" / ")}`);
  }

  if (report.verdict === "ng") {
    lines.push("", "### 差し戻し指摘");
    const findings =
      report.findings.length > 0 ? report.findings : [report.rationale];
    for (const finding of findings) {
      lines.push(`- ${finding}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export async function run(options: AdversarialOptions): Promise<TaskResult<AdversarialData>> {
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

  const evidenceMd = await readRunText(root, options.issue, "evidence.md");
  if (!evidenceMd || evidenceMd.trim().length === 0) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `Issue #${options.issue} の evidence.md が見つかりません。先に mdw:evidence を実行してください。`,
    };
  }

  // worklog.md is strictly read-only for mdw:adversarial (single writer is mdw:implement).
  const worklogMd = await readRunText(root, options.issue, "worklog.md");
  const issueInfo = await getIssue(options.issue, { cwd: root, env });
  const commonPrompt = await loadPromptFile(root, "common.md");
  const adversarialPrompt = await loadPromptFile(root, "adversarial.md");
  const snapshot = await ensureSharedContextSnapshot(
    root,
    options.issue,
    state.worktreePath,
    state.base ?? "main",
    issueInfo,
    env,
  );

  const layer3Sections: string[] = [
    adversarialPrompt.trim(),
    `## 根拠一式（evidence.md）\n\n${evidenceMd.trim()}`,
  ];
  if (worklogMd && worklogMd.trim().length > 0) {
    layer3Sections.push(`## 作業メモ（worklog.md）\n\n${worklogMd.trim()}`);
  }
  if (snapshot.meta.truncated) {
    layer3Sections.push(
      `## 差分切り詰めメタ情報\n\n共有 diff が上限 ${snapshot.meta.maxBytes} バイトを超過したため一部切り詰められています（全 ${snapshot.meta.totalBytes} バイト）。未確認・一部省略ファイル: ${snapshot.meta.truncatedFiles.join(", ")}。許容可否を判断し、limitations に記録してください。`,
    );
  }

  const prompt = assembleThreeLayerPrompt(
    commonPrompt,
    snapshot.content,
    layer3Sections.join("\n\n"),
  );

  logInfo(TASK_NAME, `AI CLI を起動 (role=adversarial, cwd=${state.worktreePath})`);
  const agentResult = await invokeAgent({
    role: "adversarial",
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
      reason: "AI CLI（adversarial）の標準出力が空でした。",
    };
  }

  if (/^MDW_STATUS:\s*WAIT\b/m.test(output)) {
    const reasonMatch = output.match(/^MDW_REASON:\s*(.+)$/m);
    const reason = reasonMatch?.[1]?.trim() || "敵対レビューで判断不能のため停止を要求しました。";
    return {
      task: TASK_NAME,
      status: "wait",
      reason,
    };
  }

  let parsed: {
    verdict?: unknown;
    rationale?: unknown;
    reason?: unknown;
    checks?: Partial<Record<keyof AdversarialChecks, unknown>>;
    findings?: unknown;
    limitations?: unknown;
  };
  try {
    parsed = parseAgentJson(output);
  } catch (error) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const rawVerdict = typeof parsed.verdict === "string" ? parsed.verdict.trim().toLowerCase() : "";
  if (rawVerdict !== "done" && rawVerdict !== "ng" && rawVerdict !== "wait") {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `不正な verdict です (adversarial): ${String(parsed.verdict)}`,
    };
  }

  const rationale =
    (typeof parsed.rationale === "string" && parsed.rationale.trim()) ||
    (typeof parsed.reason === "string" && parsed.reason.trim()) ||
    (rawVerdict === "done" ? "目的達成を覆す欠陥は確認されませんでした。" : "目的未達の指摘があります。");

  const limitationsSet = new Set<string>(normalizeStringArray(parsed.limitations));
  if (snapshot.meta.truncated) {
    limitationsSet.add(
      `共有 diff 切り詰め（上限 ${snapshot.meta.maxBytes} / 全 ${snapshot.meta.totalBytes} バイト）: ${snapshot.meta.truncatedFiles.join(", ")}`,
    );
  }

  const report: AdversarialReport = {
    issue: options.issue,
    verdict: rawVerdict,
    rationale,
    checks: {
      missingAcceptanceCriteria:
        typeof parsed.checks?.missingAcceptanceCriteria === "string" &&
        parsed.checks.missingAcceptanceCriteria.trim()
          ? parsed.checks.missingAcceptanceCriteria.trim()
          : "未記載",
      outOfScopeDrift:
        typeof parsed.checks?.outOfScopeDrift === "string" &&
        parsed.checks.outOfScopeDrift.trim()
          ? parsed.checks.outOfScopeDrift.trim()
          : "未記載",
      testentCoverage:
        typeof parsed.checks?.testentCoverage === "string" &&
        parsed.checks.testentCoverage.trim()
          ? parsed.checks.testentCoverage.trim()
          : "未記載",
      compromiseAcceptability:
        typeof parsed.checks?.compromiseAcceptability === "string" &&
        parsed.checks.compromiseAcceptability.trim()
          ? parsed.checks.compromiseAcceptability.trim()
          : "未記載",
    },
    findings: normalizeStringArray(parsed.findings),
    limitations: [...limitationsSet],
    provider: agentResult.config.provider,
  };

  const adversarialPath = await writeRunJson(root, options.issue, "adversarial.json", report);
  logInfo(TASK_NAME, `#${options.issue} 敵対レビュー結果: ${report.verdict} (${adversarialPath})`);

  let prNumber = options.prNumber ?? state.prNumber;
  let prCommented = false;
  const execOpts = { cwd: root, env };

  if (report.verdict === "done" || report.verdict === "ng") {
    if (prNumber === undefined && state.branch) {
      const found = await findPrByBranch(state.branch, execOpts);
      prNumber = found?.number;
    }
    if (prNumber !== undefined) {
      await addPrComment(prNumber, formatAdversarialComment(report), execOpts);
      prCommented = true;
      logInfo(TASK_NAME, `PR #${prNumber} に敵対レビューコメントを投稿しました`);
    }
  }

  return {
    task: TASK_NAME,
    status: report.verdict,
    ...(report.verdict !== "done" ? { reason: report.rationale } : {}),
    data: {
      issue: options.issue,
      adversarialPath,
      verdict: report.verdict,
      rationale: report.rationale,
      ...(prNumber !== undefined ? { prNumber } : {}),
      prCommented,
      provider: agentResult.config.provider,
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        issue: { type: "string" },
        pr: { type: "string" },
      },
      strict: true,
    });
    return run({
      issue: parseIssueNumber(values.issue),
      prNumber: values.pr !== undefined ? parseIssueNumber(values.pr) : undefined,
    });
  });
}
