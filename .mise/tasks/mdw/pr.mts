#!/usr/bin/env node
//MISE description="変更をコミット・プッシュし、evidence.md と worklog.md を添付した PR を作成・更新する"

import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  isMainModule,
  logInfo,
  parseIssueNumber,
  runCli,
  type TaskResult,
} from "./_lib/cli.mts";
import {
  createPr,
  editPr,
  execCommandChecked,
  findPrByBranch,
  getIssue,
  getPr,
  runGit,
} from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";
import { loadRunState, readRunText, updateRunState } from "./_lib/run-store.mts";

const TASK_NAME = "mdw:pr";

export interface PrOptions {
  issue: number;
  title?: string;
  draft?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PrData {
  issue: number;
  branch: string;
  base: string;
  prNumber: number;
  prUrl: string;
  updated: boolean;
  committed: boolean;
}

async function directoryExists(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

export function buildPrBody(
  issue: number,
  evidenceMd: string,
  worklogMd: string | undefined,
): string {
  const worklogContent = worklogMd && worklogMd.trim().length > 0 ? worklogMd.trim() : "なし";
  return `Closes #${issue}

${evidenceMd.trim()}

<details>
<summary>作業メモ（worklog.md）</summary>

${worklogContent}

</details>
`;
}

async function countCommitsAhead(
  worktreePath: string,
  baseRef: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const candidates = baseRef.startsWith("origin/") ? [baseRef] : [baseRef, `origin/${baseRef}`];
  for (const candidate of candidates) {
    const result = await runGit(["rev-list", "--count", `${candidate}..HEAD`], {
      cwd: worktreePath,
      env,
    });
    if (result.exitCode === 0) {
      const count = Number.parseInt(result.stdout.trim(), 10);
      if (Number.isFinite(count)) {
        return count;
      }
    }
  }
  return 0;
}

export async function run(options: PrOptions): Promise<TaskResult<PrData>> {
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

  const worklogMd = await readRunText(root, options.issue, "worklog.md");
  const issueInfo = await getIssue(options.issue, { cwd: root, env });
  const branch = state.branch ?? `mdw/issue-${options.issue}`;
  const base = state.base ?? "main";
  const prTitle = options.title?.trim() || `#${options.issue} ${issueInfo.title}`;
  const prBody = buildPrBody(options.issue, evidenceMd, worklogMd);

  let committed = false;
  const statusResult = await execCommandChecked("git", ["status", "--porcelain"], {
    cwd: state.worktreePath,
    env,
  });
  if (statusResult.stdout.trim().length > 0) {
    await execCommandChecked("git", ["add", "-A"], { cwd: state.worktreePath, env });
    await execCommandChecked(
      "git",
      ["commit", "-m", `feat: ${issueInfo.title} (#${options.issue})`],
      { cwd: state.worktreePath, env },
    );
    committed = true;
    logInfo(TASK_NAME, `#${options.issue} 作業ツリーの変更をコミットしました`);
  }

  const aheadCount = await countCommitsAhead(state.worktreePath, base, env);
  if (aheadCount <= 0) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `ベースブランチ ${base} に対する差分コミットがないため PR を作成できません。`,
    };
  }

  const pushResult = await runGit(["push", "-u", "origin", branch], {
    cwd: state.worktreePath,
    env,
  });
  if (pushResult.exitCode !== 0) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `git push に失敗しました (${branch}): ${pushResult.stderr.trim() || pushResult.stdout.trim()}`,
    };
  }

  const execOpts = { cwd: root, env };
  let existingPr = undefined;
  if (state.prNumber !== undefined) {
    try {
      const candidate = await getPr(state.prNumber, execOpts);
      if (candidate.state.toUpperCase() === "OPEN") {
        existingPr = candidate;
      }
    } catch {
      existingPr = undefined;
    }
  }
  if (!existingPr) {
    existingPr = await findPrByBranch(branch, execOpts);
  }

  let prNumber: number;
  let prUrl: string;
  let updated = false;

  if (existingPr) {
    await editPr(existingPr.number, { title: prTitle, body: prBody }, execOpts);
    prNumber = existingPr.number;
    prUrl = existingPr.url;
    updated = true;
    logInfo(TASK_NAME, `既存 PR を更新: #${prNumber} (${prUrl})`);
  } else {
    const created = await createPr(
      {
        title: prTitle,
        body: prBody,
        base: base.replace(/^origin\//, ""),
        head: branch,
        draft: options.draft,
      },
      execOpts,
    );
    prNumber = created.number;
    prUrl = created.url;
    logInfo(TASK_NAME, `PR を作成: #${prNumber} (${prUrl})`);
  }

  await updateRunState(root, options.issue, { prNumber, prUrl });

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      issue: options.issue,
      branch,
      base,
      prNumber,
      prUrl,
      updated,
      committed,
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        issue: { type: "string" },
        title: { type: "string" },
        draft: { type: "boolean", default: false },
      },
      strict: true,
    });
    return run({
      issue: parseIssueNumber(values.issue),
      title: values.title,
      draft: values.draft,
    });
  });
}
