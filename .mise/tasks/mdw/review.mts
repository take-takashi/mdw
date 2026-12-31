#!/usr/bin/env node
//MISE description="作業メモを非共有のまま 3 観点（security / architecture / quality）でブラインド並列レビューする"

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
import { getIssue } from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";
import { deleteRunFile, loadRunState, writeRunJson } from "./_lib/run-store.mts";

const TASK_NAME = "mdw:review";

export const REVIEW_PERSPECTIVES = ["security", "architecture", "quality"] as const;
export type ReviewPerspective = (typeof REVIEW_PERSPECTIVES)[number];

export interface ReviewFinding {
  perspective: ReviewPerspective;
  severity: string;
  file?: string;
  line?: number;
  title: string;
  detail: string;
  suggestion?: string;
}

export interface PerspectiveReviewResult {
  perspective: ReviewPerspective;
  verdict: TaskStatus;
  reason?: string;
  findings: ReviewFinding[];
  limitations: string[];
  fileCoverage: string[];
  provider?: string;
  error?: string;
}

export interface ReviewReport {
  issue: number;
  verdict: TaskStatus;
  reason?: string;
  perspectives: PerspectiveReviewResult[];
  findings: ReviewFinding[];
  limitations: string[];
  fileCoverage: string[];
}

export interface ReviewOptions {
  issue: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ReviewData {
  issue: number;
  reviewPath: string;
  verdict: TaskStatus;
  findingCount: number;
  perspectives: Array<{ perspective: ReviewPerspective; verdict: TaskStatus; reason?: string }>;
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

function parsePerspectiveOutput(
  perspective: ReviewPerspective,
  rawStdout: string,
  provider: string,
): PerspectiveReviewResult {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return {
      perspective,
      verdict: "wait",
      reason: `${perspective} レビュアーの標準出力が空でした。`,
      findings: [],
      limitations: [],
      fileCoverage: [],
      provider,
    };
  }

  if (/^MDW_STATUS:\s*WAIT\b/m.test(trimmed)) {
    const reasonMatch = trimmed.match(/^MDW_REASON:\s*(.+)$/m);
    return {
      perspective,
      verdict: "wait",
      reason: reasonMatch?.[1]?.trim() || `${perspective} レビュアーが停止を要求しました。`,
      findings: [],
      limitations: [],
      fileCoverage: [],
      provider,
    };
  }

  const parsed = parseAgentJson<{
    verdict?: unknown;
    reason?: unknown;
    findings?: unknown;
    limitations?: unknown;
    fileCoverage?: unknown;
  }>(trimmed);

  const rawVerdict = typeof parsed.verdict === "string" ? parsed.verdict.trim().toLowerCase() : "";
  if (rawVerdict !== "done" && rawVerdict !== "ng" && rawVerdict !== "wait") {
    throw new Error(`不正な verdict です (${perspective}): ${String(parsed.verdict)}`);
  }

  const findings: ReviewFinding[] = Array.isArray(parsed.findings)
    ? parsed.findings
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
        .map((item) => ({
          perspective,
          severity: typeof item.severity === "string" ? item.severity : "medium",
          ...(typeof item.file === "string" && item.file.trim() ? { file: item.file.trim() } : {}),
          ...(typeof item.line === "number" && Number.isFinite(item.line)
            ? { line: item.line }
            : {}),
          title: typeof item.title === "string" ? item.title.trim() : "指摘",
          detail: typeof item.detail === "string" ? item.detail.trim() : "",
          ...(typeof item.suggestion === "string" && item.suggestion.trim()
            ? { suggestion: item.suggestion.trim() }
            : {}),
        }))
    : [];

  return {
    perspective,
    verdict: rawVerdict,
    ...(typeof parsed.reason === "string" && parsed.reason.trim()
      ? { reason: parsed.reason.trim() }
      : {}),
    findings,
    limitations: normalizeStringArray(parsed.limitations),
    fileCoverage: normalizeStringArray(parsed.fileCoverage),
    provider,
  };
}

export async function run(options: ReviewOptions): Promise<TaskResult<ReviewData>> {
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
  const reviewCommonPrompt = await loadPromptFile(root, "review/common.md");
  const snapshot = await ensureSharedContextSnapshot(
    root,
    options.issue,
    state.worktreePath,
    state.base ?? "main",
    issueInfo,
    env,
  );

  // Clear stale adversarial output from prior loops so review:ng rewrites never carry old adversarial:ng feedback.
  await deleteRunFile(root, options.issue, "adversarial.json");

  // Blind review invariant: NEVER read worklog.md or evidence.md in mdw:review.
  logInfo(
    TASK_NAME,
    `#${options.issue} 3 観点並列レビューを開始 (${REVIEW_PERSPECTIVES.join(", ")})`,
  );

  const perspectivePrompts = await Promise.all(
    REVIEW_PERSPECTIVES.map(async (perspective) => ({
      perspective,
      promptText: await loadPromptFile(root, `review/${perspective}.md`),
    })),
  );

  const settled = await Promise.allSettled(
    perspectivePrompts.map(async ({ perspective, promptText }) => {
      const layer3Sections = [reviewCommonPrompt.trim(), promptText.trim()];
      if (snapshot.meta.truncated) {
        layer3Sections.push(
          `## 差分切り詰めメタ情報\n\n共有 diff が上限 ${snapshot.meta.maxBytes} バイトを超過したため一部切り詰められています（全 ${snapshot.meta.totalBytes} バイト）。未確認・一部省略ファイル: ${snapshot.meta.truncatedFiles.join(", ")}。必ず limitations に記録してください。`,
        );
      }
      const prompt = assembleThreeLayerPrompt(
        commonPrompt,
        snapshot.content,
        layer3Sections.join("\n\n"),
      );
      const agentResult = await invokeAgent({
        role: "review",
        subRole: perspective,
        prompt,
        cwd: state.worktreePath!,
        root,
        env,
      });
      return parsePerspectiveOutput(perspective, agentResult.stdout, agentResult.config.provider);
    }),
  );

  const perspectives: PerspectiveReviewResult[] = settled.map((entry, idx) => {
    const perspective = REVIEW_PERSPECTIVES[idx];
    if (entry.status === "fulfilled") {
      return entry.value;
    }
    const message = entry.reason instanceof Error ? entry.reason.message : String(entry.reason);
    return {
      perspective,
      verdict: "wait",
      reason: message,
      findings: [],
      limitations: [`${perspective} レビュー実行エラーにより未確認`],
      fileCoverage: [],
      error: message,
    };
  });

  const findings = perspectives.flatMap((item) => item.findings);
  const limitationsSet = new Set<string>(perspectives.flatMap((item) => item.limitations));
  if (snapshot.meta.truncated) {
    limitationsSet.add(
      `共有 diff 切り詰め（上限 ${snapshot.meta.maxBytes} / 全 ${snapshot.meta.totalBytes} バイト）: ${snapshot.meta.truncatedFiles.join(", ")}`,
    );
  }
  const fileCoverageSet = new Set<string>(perspectives.flatMap((item) => item.fileCoverage));

  const waitItems = perspectives.filter((item) => item.verdict === "wait");
  const ngItems = perspectives.filter((item) => item.verdict === "ng");

  let verdict: TaskStatus = "done";
  let reason: string | undefined;

  if (waitItems.length > 0) {
    verdict = "wait";
    reason = waitItems
      .map((item) => `${item.perspective}: ${item.reason ?? "判定不能"}`)
      .join(" / ");
  } else if (ngItems.length > 0) {
    verdict = "ng";
    reason = ngItems
      .map((item) => {
        const titles = item.findings.map((finding) => finding.title).filter(Boolean);
        return `${item.perspective}: ${item.reason ?? (titles.length > 0 ? titles.join(", ") : "修正が必要")}`;
      })
      .join(" / ");
  }

  const report: ReviewReport = {
    issue: options.issue,
    verdict,
    ...(reason ? { reason } : {}),
    perspectives,
    findings,
    limitations: [...limitationsSet],
    fileCoverage: [...fileCoverageSet],
  };

  const reviewPath = await writeRunJson(root, options.issue, "review.json", report);
  logInfo(TASK_NAME, `#${options.issue} 並列レビュー結果: ${verdict} (${reviewPath})`);

  return {
    task: TASK_NAME,
    status: verdict,
    ...(reason ? { reason } : {}),
    data: {
      issue: options.issue,
      reviewPath,
      verdict,
      findingCount: findings.length,
      perspectives: perspectives.map((item) => ({
        perspective: item.perspective,
        verdict: item.verdict,
        ...(item.reason ? { reason: item.reason } : {}),
      })),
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
