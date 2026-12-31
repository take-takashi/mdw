import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { run as runCleanup } from "../.mise/tasks/mdw/cleanup.mts";
import { run as runEvidence } from "../.mise/tasks/mdw/evidence.mts";
import { runFlow } from "../.mise/tasks/mdw/flow/auto.mts";
import { run as runImplement } from "../.mise/tasks/mdw/implement.mts";
import { run as runLabel } from "../.mise/tasks/mdw/label.mts";
import { run as runMerge } from "../.mise/tasks/mdw/merge.mts";
import { run as runPr } from "../.mise/tasks/mdw/pr.mts";
import { run as runWorktree } from "../.mise/tasks/mdw/worktree.mts";
import {
  buildEnvWithBins,
  createFakeAgent,
  createFakeGh,
  createTempGitRepo,
} from "./helpers.mts";

const NO_DOCS_STEPS = [
  "worktree",
  "implement",
  "evidence",
  "pr",
  "merge",
  "cleanup",
] as const;

type NoDocsStep = (typeof NO_DOCS_STEPS)[number];

async function runNoDocsFlow(options: {
  issue: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
}) {
  return runFlow<NoDocsStep>({
    taskName: "mdw:flow:no-docs",
    steps: NO_DOCS_STEPS,
    options,
    executeStep: async (step, issue, root, env) => {
      switch (step) {
        case "worktree":
          return runWorktree({ issue, cwd: root, env });
        case "implement":
          return runImplement({ issue, cwd: root, env });
        case "evidence":
          return runEvidence({ issue, cwd: root, env });
        case "pr":
          return runPr({ issue, cwd: root, env });
        case "merge":
          return runMerge({ issue, cwd: root, env });
        case "cleanup":
          return runCleanup({ issue, cwd: root, env });
      }
    },
  });
}

test("custom no-docs flow completes without docs step, resumes against its own STEPS, and rejects mdw:docs:done", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const docsRecord = path.join(repo.tempDir, "docs-called.json");
    const evControl = path.join(repo.tempDir, "ev-ctrl.json");

    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "201": {
          number: 201,
          title: "No docs flow test",
          body: "## 目的\nno-docs 検証\n\n## 受け入れ条件（完了条件）\n- [ ] 完了",
          url: "https://example.test/201",
          state: "OPEN",
          labels: ["mdw:issue:done"],
          comments: [],
        },
        "202": {
          number: 202,
          title: "Incompatible label",
          body: "## 目的\n互換チェック\n\n## 受け入れ条件（完了条件）\n- [ ] 停止",
          url: "https://example.test/202",
          state: "OPEN",
          labels: ["mdw:docs:done"],
          comments: [],
        },
      },
      prs: {},
      nextPrNumber: 90,
    });

    await createFakeAgent(repo.binDir, "fake-implement", {
      recordFile: path.join(repo.tempDir, "impl.json"),
      stdout: "## 変更方針と判断理由\n- code only\n",
      writeFileRel: "code.txt",
      writeFileContent: "ok\n",
    });
    await createFakeAgent(repo.binDir, "fake-docs", {
      recordFile: docsRecord,
      stdout: "should never run\n",
    });
    await createFakeAgent(repo.binDir, "fake-evidence", {
      recordFile: path.join(repo.tempDir, "ev.json"),
      controlFile: evControl,
    });
    await writeFile(
      evControl,
      JSON.stringify({ stdout: "MDW_STATUS: WAIT\nMDW_REASON: 根拠確認待ち\n" }),
      "utf8",
    );

    const env = buildEnvWithBins(repo.binDir, {
      MDW_IMPLEMENT_CMD: "fake-implement",
      MDW_DOCS_CMD: "fake-docs",
      MDW_EVIDENCE_CMD: "fake-evidence",
    });

    // Run 1: pauses at evidence with mdw:implement:done + mdw:human:wait (docs skipped!)
    const paused = await runNoDocsFlow({ issue: 201, cwd: repo.repoDir, env });
    assert.equal(paused.status, "wait");
    assert.deepEqual((await gh.readState()).issues["201"].labels.sort(), [
      "mdw:human:wait",
      "mdw:implement:done",
    ]);
    await assert.rejects(() => access(docsRecord));

    // Clear wait and resume -> resumes directly at evidence (next step after implement in NO_DOCS_STEPS)
    await runLabel({ issue: 201, clearWait: true, cwd: repo.repoDir, env });
    await writeFile(
      evControl,
      JSON.stringify({ stdout: "## 目的と達成結果\n- **目的**: 検証\n- **結論**: 達成\n" }),
      "utf8",
    );

    const resumed = await runNoDocsFlow({ issue: 201, cwd: repo.repoDir, env });
    assert.equal(resumed.status, "done");
    assert.equal(resumed.data?.lastStep, "cleanup");
    assert.deepEqual((await gh.readState()).issues["201"].labels, ["mdw:cleanup:done"]);
    await assert.rejects(() => access(docsRecord));

    // Label from auto flow (mdw:docs:done) is not in NO_DOCS_STEPS -> safe wait prompting --from
    const mismatch = await runNoDocsFlow({ issue: 202, cwd: repo.repoDir, env });
    assert.equal(mismatch.status, "wait");
    assert.match(mismatch.reason ?? "", /--from/);
  } finally {
    await repo.cleanup();
  }
});
