import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { loadRunState, readRunText, updateRunState } from "../.mise/tasks/mdw/_lib/run-store.mts";
import { run as runAuto } from "../.mise/tasks/mdw/flow/auto.mts";
import { run as runIssueNew } from "../.mise/tasks/mdw/issue/new.mts";
import { run as runLabel } from "../.mise/tasks/mdw/label.mts";
import {
  buildEnvWithBins,
  createFakeAgent,
  createFakeGh,
  createTempGitRepo,
  gitSync,
  type FakeAgentRecord,
} from "./helpers.mts";

const execFileAsync = promisify(execFile);

test("mdw:flow:auto runs full Phase 2 cycle from mdw:issue:new through merge and cleanup", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const implRecord = path.join(repo.tempDir, "impl.json");
    const docsRecord = path.join(repo.tempDir, "docs.json");
    const evRecord = path.join(repo.tempDir, "evidence.json");

    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {},
      prs: {},
      nextIssueNumber: 42,
      nextPrNumber: 70,
    });
    await createFakeAgent(repo.binDir, "fake-implement", {
      recordFile: implRecord,
      stdout: "## 変更方針と判断理由\n- hello.txt を最小構成で追加\n",
      writeFileRel: "hello.txt",
      writeFileContent: "implemented\n",
    });
    await createFakeAgent(repo.binDir, "fake-docs", {
      recordFile: docsRecord,
      stdout: "- docs/usage.md を更新\n",
      writeFileRel: "docs/usage.md",
      writeFileContent: "# Usage\nhello.txt\n",
    });
    const evidenceMd = `## 目的と達成結果
- **目的**: 疎通テスト
- **結論**: 達成

## 動作エビデンス
- hello.txt の生成を確認

## 受け入れ条件と根拠
- [x] hello.txt が作成される
  - 根拠: hello.txt

## 変更・検証・docs の要約
- 変更点: hello.txt, docs/usage.md
- 検証結果: \`node --test\` PASS
- 更新した docs: docs/usage.md

## 妥協点・未確認点
- なし
`;
    await createFakeAgent(repo.binDir, "fake-evidence", {
      recordFile: evRecord,
      stdout: evidenceMd,
    });

    const env = buildEnvWithBins(repo.binDir, {
      MDW_IMPLEMENT_CMD: "fake-implement",
      MDW_DOCS_CMD: "fake-docs",
      MDW_EVIDENCE_CMD: "fake-evidence",
    });
    const gitignoreBefore = await readFile(path.join(repo.repoDir, ".gitignore"), "utf8");

    const issueRes = await runIssueNew({
      title: "Phase 2 E2E",
      body: `## 目的
疎通テスト

## スコープ外
なし

## 設計・実装方針
最小構成

## 受け入れ条件（完了条件）
- [ ] hello.txt が作成される

## テスト観点（testent）
- 正常系: ファイル生成

## 対象ドキュメント
docs/usage.md
`,
      labels: ["enhancement"],
      cwd: repo.repoDir,
      env,
    });
    assert.equal(issueRes.status, "done");

    const res = await runAuto({ issue: 42, cwd: repo.repoDir, env });
    assert.equal(res.status, "done");
    assert.equal(res.data?.lastStep, "cleanup");
    assert.equal(res.data?.prNumber, 70);

    const worklog = await readRunText(repo.repoDir, 42, "worklog.md");
    assert.match(worklog ?? "", /変更方針と判断理由/);
    const evidence = await readRunText(repo.repoDir, 42, "evidence.md");
    assert.match(evidence ?? "", /## 目的と達成結果/);

    const ghState = await gh.readState();
    assert.deepEqual(ghState.issues["42"].labels.sort(), ["enhancement", "mdw:cleanup:done"]);
    const pr = ghState.prs?.["70"];
    assert.equal(pr?.state, "MERGED");
    assert.match(pr?.body ?? "", /^Closes #42\n\n## 目的と達成結果/);
    assert.match(pr?.body ?? "", /## 動作エビデンス/);
    assert.match(pr?.body ?? "", /<details>\n<summary>作業メモ（worklog\.md）<\/summary>/);
    assert.doesNotMatch(pr?.body ?? "", /\| --- \|/);

    // Worktree deleted after merge + cleanup
    await assert.rejects(() => access(path.join(repo.repoDir, ".worktree", "issue-42")));

    const implCalls = JSON.parse(await readFile(implRecord, "utf8")) as FakeAgentRecord[];
    assert.equal(implCalls.length, 1);
    assert.match(implCalls[0].stdin, /共通ルール・禁止事項/);
    assert.match(implCalls[0].stdin, /Issue #42: Phase 2 E2E/);

    assert.equal(await readFile(path.join(repo.repoDir, ".gitignore"), "utf8"), gitignoreBefore);
    assert.equal(gitSync(repo.repoDir, ["status", "--porcelain"]), "");
  } finally {
    await repo.cleanup();
  }
});

test("mdw:flow:auto pauses with mdw:human:wait preserving progress label and resumes through cleanup", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const agentRecordFile = path.join(repo.tempDir, "agent-records.json");
    const controlFile = path.join(repo.tempDir, "agent-ctrl.json");

    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "55": {
          number: 55,
          title: "Pause/Resume Test",
          body: "## 目的\n停止と再開の検証\n\n## 受け入れ条件（完了条件）\n- [ ] 完了する",
          url: "https://example.test/55",
          state: "OPEN",
          labels: ["mdw:issue:done"],
          comments: [],
        },
      },
      prs: {},
      nextPrNumber: 80,
    });
    await createFakeAgent(repo.binDir, "fake-claude", {
      recordFile: agentRecordFile,
      controlFile,
    });
    await createFakeAgent(repo.binDir, "fake-docs", {
      recordFile: path.join(repo.tempDir, "docs.json"),
      stdout: "更新なし\n",
    });
    await createFakeAgent(repo.binDir, "fake-evidence", {
      recordFile: path.join(repo.tempDir, "evidence.json"),
      stdout: "## 目的と達成結果\n- **目的**: 検証\n- **結論**: 達成\n",
    });
    await writeFile(
      controlFile,
      JSON.stringify({
        stdout: "MDW_STATUS: WAIT\nMDW_REASON: 仕様の確認が必要です\n\n- 残論点 A\n",
      }),
      "utf8",
    );

    const env = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_CLAUDE_CMD: "fake-claude",
      MDW_DOCS_CMD: "fake-docs",
      MDW_EVIDENCE_CMD: "fake-evidence",
    });

    // Run 1: worktree completes, implement requests WAIT
    const paused = await runAuto({ issue: 55, cwd: repo.repoDir, env });
    assert.equal(paused.status, "wait");
    assert.match(paused.reason ?? "", /仕様の確認/);

    const issueAfterPause = (await gh.readState()).issues["55"];
    assert.deepEqual(issueAfterPause.labels.sort(), ["mdw:human:wait", "mdw:worktree:done"]);
    assert.equal(issueAfterPause.comments.length, 1);
    assert.match(issueAfterPause.comments[0], /## 自走停止（mdw:human:wait）/);
    assert.match(issueAfterPause.comments[0], /`mdw:worktree:done`/);

    const stateAfterPause = await loadRunState(repo.repoDir, 55);
    assert.ok(stateAfterPause?.pausedAt);
    await updateRunState(repo.repoDir, 55, { rewriteCount: 2 });

    // Run 2 while wait label is present: aborts safely without calling agent again
    const blocked = await runAuto({ issue: 55, cwd: repo.repoDir, env });
    assert.equal(blocked.status, "wait");
    assert.equal(
      (JSON.parse(await readFile(agentRecordFile, "utf8")) as FakeAgentRecord[]).length,
      1,
    );

    // Clear wait label and resume -> skips worktree, resets rewriteCount, runs implement -> cleanup
    await runLabel({ issue: 55, clearWait: true, cwd: repo.repoDir, env });
    await writeFile(
      controlFile,
      JSON.stringify({
        stdout: "## 変更方針と判断理由\n- 再開後に実装完了\n",
        writeFileRel: "resumed.txt",
        writeFileContent: "done\n",
      }),
      "utf8",
    );

    const resumed = await runAuto({ issue: 55, cwd: repo.repoDir, env });
    assert.equal(resumed.status, "done");
    assert.equal(resumed.data?.lastStep, "cleanup");

    const finalState = await loadRunState(repo.repoDir, 55);
    assert.equal(finalState?.rewriteCount, 0);
    assert.equal(finalState?.pausedAt, undefined);
    assert.deepEqual((await gh.readState()).issues["55"].labels, ["mdw:cleanup:done"]);
  } finally {
    await repo.cleanup();
  }
});

test("mdw:flow:auto stops safely on unknown progress label and CLI returns expected exit codes", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "77": {
          number: 77,
          title: "Unknown Label",
          body: "",
          url: "https://example.test/77",
          state: "OPEN",
          labels: ["mdw:custom:done"],
          comments: [],
        },
      },
    });
    const env = buildEnvWithBins(repo.binDir);

    const res = await runAuto({ issue: 77, cwd: repo.repoDir, env });
    assert.equal(res.status, "wait");
    assert.match(res.reason ?? "", /--from/);

    const labelScript = path.resolve(".mise/tasks/mdw/label.mts");
    const okCli = await execFileAsync(
      process.execPath,
      [labelScript, "--issue", "77", "--wait"],
      { cwd: repo.repoDir, env },
    );
    const okJson = JSON.parse(okCli.stdout) as { task: string; status: string };
    assert.equal(okJson.task, "mdw:label");
    assert.equal(okJson.status, "done");

    const flowScript = path.resolve(".mise/tasks/mdw/flow/auto.mts");
    let waitExitCode = 0;
    let waitStdout = "";
    try {
      await execFileAsync(process.execPath, [flowScript, "--issue", "77"], {
        cwd: repo.repoDir,
        env,
      });
    } catch (error) {
      const err = error as { code?: number; stdout?: string };
      waitExitCode = err.code ?? 0;
      waitStdout = err.stdout ?? "";
    }
    assert.equal(waitExitCode, 20);
    assert.equal((JSON.parse(waitStdout) as { status: string }).status, "wait");

    let badExitCode = 0;
    try {
      await execFileAsync(process.execPath, [labelScript, "--issue", "abc", "--wait"], {
        cwd: repo.repoDir,
        env,
      });
    } catch (error) {
      badExitCode = (error as { code?: number }).code ?? 0;
    }
    assert.equal(badExitCode, 1);
  } finally {
    await repo.cleanup();
  }
});
