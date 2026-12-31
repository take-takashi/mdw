import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { loadRunState, readRunText } from "../.mise/tasks/mdw/_lib/run-store.mts";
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

const REVIEW_PASS = JSON.stringify({
  verdict: "done",
  reason: "問題なし",
  findings: [],
  limitations: [],
  fileCoverage: ["hello.txt"],
});

const REVIEW_NG = JSON.stringify({
  verdict: "ng",
  reason: "入力検証が不足",
  findings: [
    {
      severity: "high",
      file: "hello.txt",
      title: "バリデーション欠落",
      detail: "境界値チェックが未実装",
      suggestion: "設計から見直して根本修正する",
    },
  ],
  limitations: [],
  fileCoverage: ["hello.txt"],
});

const ADV_PASS = JSON.stringify({
  verdict: "done",
  rationale: "全受け入れ条件が実差分とテストで裏付けられている",
  checks: {
    missingAcceptanceCriteria: "なし",
    outOfScopeDrift: "なし",
    testentCoverage: "十分",
    compromiseAcceptability: "許容可",
  },
  findings: [],
  limitations: [],
});

const ADV_NG = JSON.stringify({
  verdict: "ng",
  rationale: "エラーハンドリングが目的を満たしていない",
  checks: {
    missingAcceptanceCriteria: "異常系の処理が未達",
    outOfScopeDrift: "なし",
    testentCoverage: "異常系不足",
    compromiseAcceptability: "要修正",
  },
  findings: ["エラー発生時の戻り値とメッセージ処理を根本から書き直す"],
  limitations: [],
});

const EVIDENCE_SAMPLE = `## 目的と達成結果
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

test("mdw:flow:auto runs full 9-step cycle from mdw:issue:new through review, adversarial, merge, and cleanup", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const implRecord = path.join(repo.tempDir, "impl.json");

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
      recordFile: path.join(repo.tempDir, "docs.json"),
      stdout: "- docs/usage.md を更新\n",
      writeFileRel: "docs/usage.md",
      writeFileContent: "# Usage\nhello.txt\n",
    });
    await createFakeAgent(repo.binDir, "fake-evidence", {
      recordFile: path.join(repo.tempDir, "evidence.json"),
      stdout: EVIDENCE_SAMPLE,
    });
    await createFakeAgent(repo.binDir, "fake-review-sec", {
      recordFile: path.join(repo.tempDir, "rev-sec.json"),
      stdout: REVIEW_PASS,
    });
    await createFakeAgent(repo.binDir, "fake-review-arch", {
      recordFile: path.join(repo.tempDir, "rev-arch.json"),
      stdout: REVIEW_PASS,
    });
    await createFakeAgent(repo.binDir, "fake-review-qual", {
      recordFile: path.join(repo.tempDir, "rev-qual.json"),
      stdout: REVIEW_PASS,
    });
    await createFakeAgent(repo.binDir, "fake-adv", {
      recordFile: path.join(repo.tempDir, "adv.json"),
      stdout: ADV_PASS,
    });

    const env = buildEnvWithBins(repo.binDir, {
      MDW_IMPLEMENT_CMD: "fake-implement",
      MDW_DOCS_CMD: "fake-docs",
      MDW_EVIDENCE_CMD: "fake-evidence",
      MDW_REVIEW_SECURITY_CMD: "fake-review-sec",
      MDW_REVIEW_ARCHITECTURE_CMD: "fake-review-arch",
      MDW_REVIEW_QUALITY_CMD: "fake-review-qual",
      MDW_ADVERSARIAL_CMD: "fake-adv",
    });
    const gitignoreBefore = await readFile(path.join(repo.repoDir, ".gitignore"), "utf8");

    const issueRes = await runIssueNew({
      title: "Phase 3 Full E2E",
      body: `## 目的
9 工程疎通テスト

## 受け入れ条件（完了条件）
- [ ] hello.txt が作成される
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

    const ghState = await gh.readState();
    assert.deepEqual(ghState.issues["42"].labels.sort(), ["enhancement", "mdw:cleanup:done"]);
    const pr = ghState.prs?.["70"];
    assert.equal(pr?.state, "MERGED");
    assert.equal(pr?.comments?.length, 1);
    assert.match(pr?.comments?.[0] ?? "", /## 敵対レビュー結果: PASS/);
    assert.doesNotMatch(pr?.body ?? "", /\| --- \|/);

    await assert.rejects(() => access(path.join(repo.repoDir, ".worktree", "issue-42")));
    assert.equal(await readFile(path.join(repo.repoDir, ".gitignore"), "utf8"), gitignoreBefore);
    assert.equal(gitSync(repo.repoDir, ["status", "--porcelain"]), "");
  } finally {
    await repo.cleanup();
  }
});

test("mdw:flow:auto handles review:ng and adversarial:ng rewrite loops cleanly on the same PR", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const implRecord = path.join(repo.tempDir, "impl.json");
    const secCtrl = path.join(repo.tempDir, "sec-ctrl.json");
    const advCtrl = path.join(repo.tempDir, "adv-ctrl.json");
    const implCtrl = path.join(repo.tempDir, "impl-ctrl.json");

    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "60": {
          number: 60,
          title: "Rewrite Loop Test",
          body: "## 目的\n書き直しループ検証\n\n## 受け入れ条件（完了条件）\n- [ ] 修正後に通過",
          url: "https://example.test/60",
          state: "OPEN",
          labels: ["mdw:issue:done"],
          comments: [],
        },
      },
      prs: {},
      nextPrNumber: 70,
    });

    await writeFile(
      implCtrl,
      JSON.stringify({
        sequence: [
          { stdout: "## 変更方針と判断理由\n- v1\n", writeFileRel: "hello.txt", writeFileContent: "v1\n" },
          { stdout: "## 変更方針と判断理由\n- v2 (review:ng 書き直し)\n", writeFileRel: "hello.txt", writeFileContent: "v2\n" },
          { stdout: "## 変更方針と判断理由\n- v3 (adversarial:ng 書き直し)\n", writeFileRel: "hello.txt", writeFileContent: "v3\n" },
        ],
      }),
      "utf8",
    );
    await writeFile(
      secCtrl,
      JSON.stringify({
        sequence: [{ stdout: REVIEW_NG }, { stdout: REVIEW_PASS }, { stdout: REVIEW_PASS }],
      }),
      "utf8",
    );
    await writeFile(
      advCtrl,
      JSON.stringify({
        sequence: [{ stdout: ADV_NG }, { stdout: ADV_PASS }],
      }),
      "utf8",
    );

    await createFakeAgent(repo.binDir, "fake-implement", {
      recordFile: implRecord,
      controlFile: implCtrl,
    });
    await createFakeAgent(repo.binDir, "fake-docs", {
      recordFile: path.join(repo.tempDir, "docs.json"),
      stdout: "更新なし\n",
    });
    await createFakeAgent(repo.binDir, "fake-evidence", {
      recordFile: path.join(repo.tempDir, "evidence.json"),
      stdout: EVIDENCE_SAMPLE,
    });
    await createFakeAgent(repo.binDir, "fake-review-sec", {
      recordFile: path.join(repo.tempDir, "rev-sec.json"),
      controlFile: secCtrl,
    });
    await createFakeAgent(repo.binDir, "fake-review-arch", {
      recordFile: path.join(repo.tempDir, "rev-arch.json"),
      stdout: REVIEW_PASS,
    });
    await createFakeAgent(repo.binDir, "fake-review-qual", {
      recordFile: path.join(repo.tempDir, "rev-qual.json"),
      stdout: REVIEW_PASS,
    });
    await createFakeAgent(repo.binDir, "fake-adv", {
      recordFile: path.join(repo.tempDir, "adv.json"),
      controlFile: advCtrl,
    });

    const env = buildEnvWithBins(repo.binDir, {
      MDW_IMPLEMENT_CMD: "fake-implement",
      MDW_DOCS_CMD: "fake-docs",
      MDW_EVIDENCE_CMD: "fake-evidence",
      MDW_REVIEW_SECURITY_CMD: "fake-review-sec",
      MDW_REVIEW_ARCHITECTURE_CMD: "fake-review-arch",
      MDW_REVIEW_QUALITY_CMD: "fake-review-qual",
      MDW_ADVERSARIAL_CMD: "fake-adv",
      MDW_MAX_REWRITES: "3",
    });

    const res = await runAuto({ issue: 60, cwd: repo.repoDir, env });
    assert.equal(res.status, "done");
    assert.equal(res.data?.lastStep, "cleanup");

    const implCalls = JSON.parse(await readFile(implRecord, "utf8")) as FakeAgentRecord[];
    assert.equal(implCalls.length, 3);
    // Call 2 (after review:ng) gets review.json
    assert.match(implCalls[1].stdin, /並列レビュー指摘（review\.json）/);
    assert.doesNotMatch(implCalls[1].stdin, /敵対レビュー指摘（adversarial\.json）/);
    // Call 3 (after adversarial:ng) gets adversarial.json and NOT passing review.json
    assert.match(implCalls[2].stdin, /敵対レビュー指摘（adversarial\.json）/);
    assert.doesNotMatch(implCalls[2].stdin, /並列レビュー指摘（review\.json）/);

    const finalState = await loadRunState(repo.repoDir, 60);
    assert.equal(finalState?.rewriteCount, 2);

    const ghState = await gh.readState();
    assert.equal(Object.keys(ghState.prs ?? {}).length, 1);
    const pr = ghState.prs?.["70"];
    assert.equal(pr?.comments?.length, 2);
    assert.match(pr?.comments?.[0] ?? "", /## 敵対レビュー結果: NG/);
    assert.match(pr?.comments?.[1] ?? "", /## 敵対レビュー結果: PASS/);
    assert.deepEqual(ghState.issues["60"].labels, ["mdw:cleanup:done"]);
    assert.match((await readRunText(repo.repoDir, 60, "worklog.md")) ?? "", /v3/);
  } finally {
    await repo.cleanup();
  }
});

test("MDW_MAX_REWRITES cap pauses with mdw:review:ng + mdw:human:wait and resets rewriteCount to 0 on resume", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const secCtrl = path.join(repo.tempDir, "sec-ctrl.json");

    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "65": {
          number: 65,
          title: "Cap Test",
          body: "## 目的\n上限安全弁の検証\n\n## 受け入れ条件（完了条件）\n- [ ] 上限停止と再開リセット",
          url: "https://example.test/65",
          state: "OPEN",
          labels: ["mdw:issue:done"],
          comments: [],
        },
      },
      prs: {},
      nextPrNumber: 80,
    });

    await writeFile(secCtrl, JSON.stringify({ stdout: REVIEW_NG }), "utf8");
    await createFakeAgent(repo.binDir, "fake-implement", {
      recordFile: path.join(repo.tempDir, "impl.json"),
      stdout: "## 変更方針と判断理由\n- impl\n",
      writeFileRel: "hello.txt",
      writeFileContent: "cap\n",
    });
    await createFakeAgent(repo.binDir, "fake-docs", {
      recordFile: path.join(repo.tempDir, "docs.json"),
      stdout: "更新なし\n",
    });
    await createFakeAgent(repo.binDir, "fake-evidence", {
      recordFile: path.join(repo.tempDir, "evidence.json"),
      stdout: EVIDENCE_SAMPLE,
    });
    await createFakeAgent(repo.binDir, "fake-review-sec", {
      recordFile: path.join(repo.tempDir, "rev-sec.json"),
      controlFile: secCtrl,
    });
    await createFakeAgent(repo.binDir, "fake-review-arch", {
      recordFile: path.join(repo.tempDir, "rev-arch.json"),
      stdout: REVIEW_PASS,
    });
    await createFakeAgent(repo.binDir, "fake-review-qual", {
      recordFile: path.join(repo.tempDir, "rev-qual.json"),
      stdout: REVIEW_PASS,
    });
    await createFakeAgent(repo.binDir, "fake-adv", {
      recordFile: path.join(repo.tempDir, "adv.json"),
      stdout: ADV_PASS,
    });

    const env = buildEnvWithBins(repo.binDir, {
      MDW_IMPLEMENT_CMD: "fake-implement",
      MDW_DOCS_CMD: "fake-docs",
      MDW_EVIDENCE_CMD: "fake-evidence",
      MDW_REVIEW_SECURITY_CMD: "fake-review-sec",
      MDW_REVIEW_ARCHITECTURE_CMD: "fake-review-arch",
      MDW_REVIEW_QUALITY_CMD: "fake-review-qual",
      MDW_ADVERSARIAL_CMD: "fake-adv",
      MDW_MAX_REWRITES: "1",
    });

    // Pass 1 review:ng -> rewriteCount=1; Pass 2 review:ng -> hits cap -> pause with wait!
    const paused = await runAuto({ issue: 65, cwd: repo.repoDir, env });
    assert.equal(paused.status, "wait");
    assert.match(paused.reason ?? "", /上限（1 回）/);

    const pausedIssue = (await gh.readState()).issues["65"];
    assert.deepEqual(pausedIssue.labels.sort(), ["mdw:human:wait", "mdw:review:ng"]);
    assert.equal(pausedIssue.comments.length, 1);
    assert.match(pausedIssue.comments[0], /`mdw:review:ng`/);

    const pausedState = await loadRunState(repo.repoDir, 65);
    assert.equal(pausedState?.rewriteCount, 1);
    assert.ok(pausedState?.pausedAt);

    // Clear wait label and fix reviewer -> resume resets rewriteCount=0 and finishes!
    await runLabel({ issue: 65, clearWait: true, cwd: repo.repoDir, env });
    await writeFile(secCtrl, JSON.stringify({ stdout: REVIEW_PASS }), "utf8");

    const resumed = await runAuto({ issue: 65, cwd: repo.repoDir, env });
    assert.equal(resumed.status, "done");
    assert.equal(resumed.data?.lastStep, "cleanup");

    const finalState = await loadRunState(repo.repoDir, 65);
    assert.equal(finalState?.rewriteCount, 0);
    assert.equal(finalState?.pausedAt, undefined);
    assert.deepEqual((await gh.readState()).issues["65"].labels, ["mdw:cleanup:done"]);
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
