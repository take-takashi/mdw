import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  collectUnifiedDiff,
  writeSharedContextSnapshot,
} from "../.mise/tasks/mdw/_lib/context.mts";
import {
  readRunText,
  updateRunState,
  writeRunText,
} from "../.mise/tasks/mdw/_lib/run-store.mts";
import { run as runDocs } from "../.mise/tasks/mdw/docs.mts";
import { run as runEvidence } from "../.mise/tasks/mdw/evidence.mts";
import { run as runMerge } from "../.mise/tasks/mdw/merge.mts";
import { buildPrBody, run as runPr } from "../.mise/tasks/mdw/pr.mts";
import { run as runWorktree } from "../.mise/tasks/mdw/worktree.mts";
import {
  buildEnvWithBins,
  createFakeAgent,
  createFakeGh,
  createTempGitRepo,
  gitSync,
  type FakeAgentRecord,
} from "./helpers.mts";

test("collectUnifiedDiff includes committed, staged, unstaged, untracked files and truncates deterministically", async () => {
  const repo = await createTempGitRepo();
  try {
    const wt = await runWorktree({ issue: 101, cwd: repo.repoDir });
    const wtPath = wt.data!.worktreePath;

    // 1. Committed change
    await writeFile(path.join(wtPath, "committed.txt"), "committed line\n", "utf8");
    gitSync(wtPath, ["add", "committed.txt"]);
    gitSync(wtPath, ["commit", "-m", "feat: committed file"]);

    // 2. Staged change
    await writeFile(path.join(wtPath, "staged.txt"), "staged line\n", "utf8");
    gitSync(wtPath, ["add", "staged.txt"]);

    // 3. Unstaged modification
    await writeFile(path.join(wtPath, "README.md"), "# Test Repo\nmodified\n", "utf8");

    // 4. Untracked file
    await writeFile(path.join(wtPath, "untracked.txt"), `${"x".repeat(400)}\n`, "utf8");

    const full = await collectUnifiedDiff(wtPath, "main", 65536);
    assert.equal(full.truncated, false);
    assert.deepEqual(full.changedFiles, [
      "A committed.txt",
      "A staged.txt",
      "A untracked.txt",
      "M README.md",
    ]);
    assert.match(full.diffText, /committed line/);
    assert.match(full.diffText, /staged line/);
    assert.match(full.diffText, /modified/);
    assert.match(full.diffText, /xxxx/);

    const truncated = await collectUnifiedDiff(wtPath, "main", 220);
    assert.equal(truncated.truncated, true);
    assert.ok(Buffer.byteLength(truncated.diffText, "utf8") <= 220);
    assert.equal(truncated.changedFiles.length, 4);
    assert.ok(truncated.truncatedFiles.length >= 1);

    const issue = { number: 101, title: "Snapshot Test", body: "Body text" };
    const snap1 = await writeSharedContextSnapshot(repo.repoDir, 101, wtPath, "main", issue);
    const snap2 = await writeSharedContextSnapshot(repo.repoDir, 101, wtPath, "main", issue);
    assert.equal(snap1.content, snap2.content);
    assert.doesNotMatch(snap1.content, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  } finally {
    await repo.cleanup();
  }
});

test("mdw:docs updates worktree docs without touching worklog.md and mdw:evidence captures test output", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "102": {
          number: 102,
          title: "Docs & Evidence Test",
          body: "## 目的\n事実ベース更新\n\n## 受け入れ条件（完了条件）\n- [ ] 動作する",
          url: "https://example.test/102",
          state: "OPEN",
          labels: ["mdw:implement:done"],
          comments: [],
        },
      },
    });

    const wt = await runWorktree({ issue: 102, cwd: repo.repoDir });
    const wtPath = wt.data!.worktreePath;
    await writeFile(path.join(wtPath, "impl.txt"), "feature\n", "utf8");
    const originalWorklog = "## 変更方針と判断理由\n- impl.txt を追加\n";
    await writeRunText(repo.repoDir, 102, "worklog.md", originalWorklog);

    const docsRecord = path.join(repo.tempDir, "docs-agent.json");
    const evRecord = path.join(repo.tempDir, "ev-agent.json");
    await createFakeAgent(repo.binDir, "fake-docs", {
      recordFile: docsRecord,
      stdout: "- docs/guide.md を更新しました\n",
      writeFileRel: "docs/guide.md",
      writeFileContent: "# Guide\nimpl.txt を追加済み\n",
    });
    const evidenceSample = `## 目的と達成結果
- **目的**: 事実ベース更新
- **結論**: 達成

## 受け入れ条件と根拠
- [x] 動作する
  - 根拠: impl.txt およびテスト PASS

## 変更・検証・docs の要約
- 変更点: impl.txt, docs/guide.md
- 検証結果: node -e PASS
- 更新した docs: docs/guide.md

## 妥協点・未確認点
- なし
`;
    await createFakeAgent(repo.binDir, "fake-evidence", {
      recordFile: evRecord,
      stdout: evidenceSample,
    });

    const env = buildEnvWithBins(repo.binDir, {
      MDW_DOCS_CMD: "fake-docs",
      MDW_EVIDENCE_CMD: "fake-evidence",
      MDW_TEST_CMD: "node -e 'console.log(\"TEST_OK\")'",
    });

    const docsRes = await runDocs({ issue: 102, cwd: repo.repoDir, env });
    assert.equal(docsRes.status, "done");
    assert.equal(await readRunText(repo.repoDir, 102, "worklog.md"), originalWorklog);

    const evRes = await runEvidence({ issue: 102, cwd: repo.repoDir, env });
    assert.equal(evRes.status, "done");
    const evSaved = await readRunText(repo.repoDir, 102, "evidence.md");
    assert.match(evSaved ?? "", /## 目的と達成結果/);
    assert.doesNotMatch(evSaved ?? "", /\| --- \|/);

    const evCalls = JSON.parse(await readFile(evRecord, "utf8")) as FakeAgentRecord[];
    assert.equal(evCalls.length, 1);
    assert.match(evCalls[0].stdin, /TEST_OK/);
    assert.match(evCalls[0].stdin, /docs\/guide\.md/);
  } finally {
    await repo.cleanup();
  }
});

test("mdw:pr builds table-free body, commits/pushes idempotently, and mdw:merge handles merge/already-merged/failure", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "103": {
          number: 103,
          title: "PR & Merge Test",
          body: "## 目的\n出口テスト\n\n## 受け入れ条件（完了条件）\n- [ ] PR 作成",
          url: "https://example.test/103",
          state: "OPEN",
          labels: ["mdw:evidence:done"],
          comments: [],
        },
      },
      prs: {},
      nextPrNumber: 50,
    });
    const env = buildEnvWithBins(repo.binDir);

    const wt = await runWorktree({ issue: 103, cwd: repo.repoDir, env });
    const wtPath = wt.data!.worktreePath;
    await mkdir(path.join(wtPath, "src"), { recursive: true });
    await writeFile(path.join(wtPath, "src", "index.txt"), "hello\n", "utf8");

    // Missing evidence.md -> wait
    const noEvidence = await runPr({ issue: 103, cwd: repo.repoDir, env });
    assert.equal(noEvidence.status, "wait");
    assert.match(noEvidence.reason ?? "", /evidence\.md/);

    const evidenceText = `## 目的と達成結果
- **目的**: 出口テスト
- **結論**: 達成
`;
    const worklogText = `## 変更方針と判断理由
- 最小構成で実装
`;
    await writeRunText(repo.repoDir, 103, "evidence.md", evidenceText);
    await writeRunText(repo.repoDir, 103, "worklog.md", worklogText);

    const previewBody = buildPrBody(103, evidenceText, worklogText);
    assert.match(previewBody, /^Closes #103\n\n## 目的と達成結果/);
    assert.match(previewBody, /<details>\n<summary>作業メモ（worklog\.md）<\/summary>/);
    assert.doesNotMatch(previewBody, /\| --- \|/);

    const createdPr = await runPr({ issue: 103, cwd: repo.repoDir, env });
    assert.equal(createdPr.status, "done");
    assert.equal(createdPr.data?.prNumber, 50);
    assert.equal(createdPr.data?.updated, false);
    assert.equal(createdPr.data?.committed, true);

    // Second run updates existing PR idempotently
    const updatedPr = await runPr({ issue: 103, cwd: repo.repoDir, env });
    assert.equal(updatedPr.status, "done");
    assert.equal(updatedPr.data?.prNumber, 50);
    assert.equal(updatedPr.data?.updated, true);

    // Merge failure converts to wait
    const stFail = await gh.readState();
    stFail.failMergeReason = "required status check pending";
    await gh.writeState(stFail);

    const mergeFail = await runMerge({ issue: 103, method: "squash", cwd: repo.repoDir, env });
    assert.equal(mergeFail.status, "wait");
    assert.match(mergeFail.reason ?? "", /required status check pending/);

    // Clear failure -> merge succeeds
    const stOk = await gh.readState();
    delete stOk.failMergeReason;
    await gh.writeState(stOk);

    const mergeOk = await runMerge({ issue: 103, method: "squash", cwd: repo.repoDir, env });
    assert.equal(mergeOk.status, "done");
    assert.equal(mergeOk.data?.alreadyMerged, false);
    assert.equal((await gh.readState()).prs?.["50"].mergeMethod, "squash");

    // Already merged -> idempotent done
    const mergeAgain = await runMerge({ issue: 103, cwd: repo.repoDir, env });
    assert.equal(mergeAgain.status, "done");
    assert.equal(mergeAgain.data?.alreadyMerged, true);

    // Closed PR -> wait
    await updateRunState(repo.repoDir, 104, { prNumber: 51 });
    const stClosed = await gh.readState();
    stClosed.prs = stClosed.prs ?? {};
    stClosed.prs["51"] = { number: 51, state: "CLOSED", url: "https://example.test/pull/51" };
    await gh.writeState(stClosed);

    const closedRes = await runMerge({ issue: 104, cwd: repo.repoDir, env });
    assert.equal(closedRes.status, "wait");
    assert.match(closedRes.reason ?? "", /クローズ/);
  } finally {
    await repo.cleanup();
  }
});
