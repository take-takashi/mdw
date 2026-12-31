import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { run as runIntent } from "../.mise/tasks/mdw/intent.mts";
import { run as runInterview } from "../.mise/tasks/mdw/interview.mts";
import { run as runIssueNew } from "../.mise/tasks/mdw/issue/new.mts";
import {
  buildEnvWithBins,
  createFakeAgent,
  createFakeGh,
  createTempGitRepo,
  type FakeAgentRecord,
} from "./helpers.mts";

test("mdw:intent reports docs/intent.md status and prompt guide", async () => {
  const repo = await createTempGitRepo();
  try {
    const missing = await runIntent({ cwd: repo.repoDir });
    assert.equal(missing.status, "done");
    assert.equal(missing.data?.exists, false);
    assert.match(missing.data?.prompt ?? "", /未作成/);
    assert.match(missing.data?.prompt ?? "", /docs\/intent\.md/);

    await mkdir(path.join(repo.repoDir, "docs"), { recursive: true });
    await writeFile(path.join(repo.repoDir, "docs", "intent.md"), "# Intent\n", "utf8");

    const present = await runIntent({ cwd: repo.repoDir });
    assert.equal(present.status, "done");
    assert.equal(present.data?.exists, true);
    assert.match(present.data?.prompt ?? "", /既存ファイルあり/);
  } finally {
    await repo.cleanup();
  }
});

test("mdw:interview supports --prompt output and interactive launch with subscription billing guard", async () => {
  const repo = await createTempGitRepo();
  try {
    await mkdir(path.join(repo.repoDir, "docs"), { recursive: true });
    await writeFile(path.join(repo.repoDir, "docs", "intent.md"), "# Repo Principles\n", "utf8");

    const promptRes = await runInterview({
      promptOnly: true,
      topic: "検索機能の追加",
      cwd: repo.repoDir,
    });
    assert.equal(promptRes.status, "done");
    assert.equal(promptRes.data?.mode, "prompt");
    assert.match(promptRes.data?.prompt ?? "", /事前壁打ちガイド/);
    assert.match(promptRes.data?.prompt ?? "", /Repo Principles/);
    assert.match(promptRes.data?.prompt ?? "", /検索機能の追加/);

    const missingCliRes = await runInterview({
      provider: "agy",
      cwd: repo.repoDir,
      env: buildEnvWithBins(repo.binDir, {
        MDW_INTERVIEW_CMD: "nonexistent-interactive-cli",
        MDW_DEFAULT_BILLING: "subscription",
      }),
    });
    assert.equal(missingCliRes.status, "wait");
    assert.match(missingCliRes.reason ?? "", /--prompt/);

    const recordFile = path.join(repo.tempDir, "interview-records.json");
    await createFakeAgent(repo.binDir, "fake-interactive", {
      recordFile,
      stdout: "interactive session ok\n",
    });

    const interactiveRes = await runInterview({
      topic: "CLI 疎通確認",
      interactiveStdio: "pipe",
      cwd: repo.repoDir,
      env: buildEnvWithBins(repo.binDir, {
        MDW_INTERVIEW_CMD: "fake-interactive",
        MDW_DEFAULT_BILLING: "subscription",
        ANTHROPIC_API_KEY: "should-be-stripped",
        CUSTOM_KEEP_VAR: "kept",
      }),
    });
    assert.equal(interactiveRes.status, "done");
    assert.equal(interactiveRes.data?.mode, "interactive");

    const records = JSON.parse(await readFile(recordFile, "utf8")) as FakeAgentRecord[];
    assert.equal(records.length, 1);
    assert.equal(records[0].env.ANTHROPIC_API_KEY, undefined);
    assert.equal(records[0].env.CUSTOM_KEEP_VAR, "kept");
  } finally {
    await repo.cleanup();
  }
});

test("mdw:issue:new outputs prompt, validates template, supports --dry-run, and creates Issue with mdw:issue:done", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {},
      nextIssueNumber: 12,
    });
    const env = buildEnvWithBins(repo.binDir);

    const promptRes = await runIssueNew({
      promptOnly: true,
      topic: "通知機能",
      cwd: repo.repoDir,
      env,
    });
    assert.equal(promptRes.status, "done");
    assert.equal(promptRes.data?.mode, "prompt");
    assert.match(promptRes.data?.prompt ?? "", /## テスト観点（testent）/);
    assert.match(promptRes.data?.prompt ?? "", /通知機能/);

    await assert.rejects(
      () =>
        runIssueNew({
          title: "Bad issue",
          body: "## 概要\n不足テンプレート",
          cwd: repo.repoDir,
          env,
        }),
      /必須見出し/,
    );

    const validBody = `## 目的
通知機能を実装する。

## スコープ外
メール送信は対象外。

## 設計・実装方針
標準 API のみで実装する。

## 受け入れ条件（完了条件）
- [ ] 通知が出力される

## テスト観点（testent）
- 正常系: 通知生成
- 異常系 / 境界値: 空入力

## 対象ドキュメント
docs/README.md
`;

    const dryRes = await runIssueNew({
      title: "通知機能の追加",
      body: validBody,
      labels: ["enhancement"],
      dryRun: true,
      cwd: repo.repoDir,
      env,
    });
    assert.equal(dryRes.status, "done");
    assert.equal(dryRes.data?.mode, "create");
    if (dryRes.data?.mode === "create") {
      assert.equal(dryRes.data.dryRun, true);
      assert.deepEqual(dryRes.data.labels, ["enhancement", "mdw:issue:done"]);
    }
    assert.equal(Object.keys((await gh.readState()).issues).length, 0);

    const createdRes = await runIssueNew({
      title: "通知機能の追加",
      body: validBody,
      labels: ["enhancement"],
      cwd: repo.repoDir,
      env,
    });
    assert.equal(createdRes.status, "done");
    if (createdRes.data?.mode === "create") {
      assert.equal(createdRes.data.number, 12);
      assert.deepEqual(createdRes.data.labels, ["enhancement", "mdw:issue:done"]);
    }

    const stored = (await gh.readState()).issues["12"];
    assert.equal(stored.title, "通知機能の追加");
    assert.deepEqual(stored.labels.sort(), ["enhancement", "mdw:issue:done"]);
  } finally {
    await repo.cleanup();
  }
});
