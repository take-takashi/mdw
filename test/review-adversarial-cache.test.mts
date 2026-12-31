import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { parseAgentJson } from "../.mise/tasks/mdw/_lib/agent-client.mts";
import {
  readRunJson,
  readRunText,
  writeRunText,
} from "../.mise/tasks/mdw/_lib/run-store.mts";
import {
  formatAdversarialComment,
  run as runAdversarial,
  type AdversarialReport,
} from "../.mise/tasks/mdw/adversarial.mts";
import { run as runEvidence } from "../.mise/tasks/mdw/evidence.mts";
import { run as runPr } from "../.mise/tasks/mdw/pr.mts";
import { run as runReview, type ReviewReport } from "../.mise/tasks/mdw/review.mts";
import { run as runWorktree } from "../.mise/tasks/mdw/worktree.mts";
import {
  buildEnvWithBins,
  createFakeAgent,
  createFakeGh,
  createTempGitRepo,
  type FakeAgentRecord,
} from "./helpers.mts";

function extractLayer1And2Prefix(prompt: string): Buffer {
  const parts = prompt.split("\n\n---\n\n");
  assert.ok(parts.length >= 3, "prompt must contain Layer 1, Layer 2, and Layer 3");
  // Everything up through the end of Layer 2 (before Layer 3 starts).
  const marker = "\n\n---\n\n";
  const firstSep = prompt.indexOf(marker);
  const secondSep = prompt.indexOf(marker, firstSep + marker.length);
  return Buffer.from(prompt.slice(0, secondSep + marker.length), "utf8");
}

test("parseAgentJson parses raw JSON, fenced JSON, and prose-wrapped JSON", () => {
  assert.deepEqual(parseAgentJson('{"verdict":"done","findings":[]}'), {
    verdict: "done",
    findings: [],
  });
  assert.deepEqual(
    parseAgentJson('以下が結果です:\n```json\n{"verdict":"ng","reason":"fix"}\n```\n以上'),
    { verdict: "ng", reason: "fix" },
  );
  assert.deepEqual(
    parseAgentJson('前置き {"verdict":"wait","note":"brace } in string"} 後置き'),
    { verdict: "wait", note: "brace } in string" },
  );
  assert.throws(() => parseAgentJson("no json here"));
});

test("evidence -> review (3 parallel) -> adversarial share byte-identical Layer 1+2 prefix and keep review blind", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "301": {
          number: 301,
          title: "Cache & Blind Test",
          body: "## 目的\nキャッシュとブラインド性検証\n\n## 受け入れ条件（完了条件）\n- [ ] 5 呼び出し先頭一致",
          url: "https://example.test/301",
          state: "OPEN",
          labels: ["mdw:docs:done"],
          comments: [],
        },
      },
      prs: {},
      nextPrNumber: 101,
    });

    const wt = await runWorktree({ issue: 301, cwd: repo.repoDir });
    const wtPath = wt.data!.worktreePath;
    await writeFile(path.join(wtPath, "feature.txt"), "feature content\n", "utf8");

    const worklogSentinel = "WORKLOG_SECRET_SENTINEL_9f8e7d";
    const evidenceSentinel = "EVIDENCE_SECRET_SENTINEL_1a2b3c";
    const originalWorklog = `## 変更方針と判断理由\n- ${worklogSentinel}\n`;
    await writeRunText(repo.repoDir, 301, "worklog.md", originalWorklog);

    const evRecord = path.join(repo.tempDir, "ev.json");
    const secRecord = path.join(repo.tempDir, "sec.json");
    const archRecord = path.join(repo.tempDir, "arch.json");
    const qualRecord = path.join(repo.tempDir, "qual.json");
    const advRecord = path.join(repo.tempDir, "adv.json");

    const evOutput = `## 目的と達成結果\n- **目的**: 検証\n- **結論**: 達成 (${evidenceSentinel})\n`;
    const reviewPass = JSON.stringify({
      verdict: "done",
      reason: "問題なし",
      findings: [],
      limitations: [],
      fileCoverage: ["feature.txt"],
    });
    const advPass = JSON.stringify({
      verdict: "done",
      rationale: "根拠と差分が一致しており目的達成",
      checks: {
        missingAcceptanceCriteria: "なし",
        outOfScopeDrift: "なし",
        testentCoverage: "十分",
        compromiseAcceptability: "許容可",
      },
      findings: [],
      limitations: [],
    });

    await createFakeAgent(repo.binDir, "fake-ev", { recordFile: evRecord, stdout: evOutput });
    await createFakeAgent(repo.binDir, "fake-sec", { recordFile: secRecord, stdout: reviewPass });
    await createFakeAgent(repo.binDir, "fake-arch", { recordFile: archRecord, stdout: reviewPass });
    await createFakeAgent(repo.binDir, "fake-qual", { recordFile: qualRecord, stdout: reviewPass });
    await createFakeAgent(repo.binDir, "fake-adv", { recordFile: advRecord, stdout: advPass });

    const env = buildEnvWithBins(repo.binDir, {
      MDW_EVIDENCE_CMD: "fake-ev",
      MDW_REVIEW_SECURITY_CMD: "fake-sec",
      MDW_REVIEW_ARCHITECTURE_CMD: "fake-arch",
      MDW_REVIEW_QUALITY_CMD: "fake-qual",
      MDW_ADVERSARIAL_CMD: "fake-adv",
    });

    const evRes = await runEvidence({ issue: 301, cwd: repo.repoDir, env });
    assert.equal(evRes.status, "done");

    const prRes = await runPr({ issue: 301, cwd: repo.repoDir, env });
    assert.equal(prRes.status, "done");
    const prBodyBeforeAdv = (await gh.readState()).prs?.["101"].body;

    const revRes = await runReview({ issue: 301, cwd: repo.repoDir, env });
    assert.equal(revRes.status, "done");

    const advRes = await runAdversarial({ issue: 301, cwd: repo.repoDir, env });
    assert.equal(advRes.status, "done");
    assert.equal(advRes.data?.prCommented, true);

    const allPrompts = [
      (JSON.parse(await readFile(evRecord, "utf8")) as FakeAgentRecord[])[0].stdin,
      (JSON.parse(await readFile(secRecord, "utf8")) as FakeAgentRecord[])[0].stdin,
      (JSON.parse(await readFile(archRecord, "utf8")) as FakeAgentRecord[])[0].stdin,
      (JSON.parse(await readFile(qualRecord, "utf8")) as FakeAgentRecord[])[0].stdin,
      (JSON.parse(await readFile(advRecord, "utf8")) as FakeAgentRecord[])[0].stdin,
    ];

    const basePrefix = extractLayer1And2Prefix(allPrompts[0]);
    for (let i = 1; i < allPrompts.length; i += 1) {
      const otherPrefix = extractLayer1And2Prefix(allPrompts[i]);
      assert.equal(
        Buffer.compare(basePrefix, otherPrefix),
        0,
        `prompt[${i}] Layer 1 + Layer 2 prefix must be byte-identical to evidence`,
      );
    }

    // Blind review invariant: none of the 3 reviewers receive worklog.md or evidence.md
    for (const reviewIdx of [1, 2, 3]) {
      assert.equal(allPrompts[reviewIdx].includes(worklogSentinel), false);
      assert.equal(allPrompts[reviewIdx].includes(evidenceSentinel), false);
    }

    // Adversarial receives both worklog.md and evidence.md, without modifying either or PR body
    assert.equal(allPrompts[4].includes(worklogSentinel), true);
    assert.equal(allPrompts[4].includes(evidenceSentinel), true);
    assert.equal(await readRunText(repo.repoDir, 301, "worklog.md"), originalWorklog);

    const prAfter = (await gh.readState()).prs?.["101"];
    assert.equal(prAfter?.body, prBodyBeforeAdv);
    assert.equal(prAfter?.comments?.length, 1);
    assert.match(prAfter?.comments?.[0] ?? "", /## 敵対レビュー結果: PASS/);
    assert.doesNotMatch(prAfter?.comments?.[0] ?? "", /### 差し戻し指摘/);
    assert.doesNotMatch(prAfter?.comments?.[0] ?? "", /\| --- \|/);
  } finally {
    await repo.cleanup();
  }
});

test("mdw:review waits safely when any parallel reviewer fails (Promise.allSettled)", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "302": {
          number: 302,
          title: "Parallel Failure Test",
          body: "## 目的\n並列耐障害テスト\n\n## 受け入れ条件（完了条件）\n- [ ] 失敗時に通過しない",
          url: "https://example.test/302",
          state: "OPEN",
          labels: ["mdw:pr:done"],
          comments: [],
        },
      },
    });
    const wt = await runWorktree({ issue: 302, cwd: repo.repoDir });
    await writeFile(path.join(wt.data!.worktreePath, "a.txt"), "a\n", "utf8");

    const passJson = JSON.stringify({
      verdict: "done",
      findings: [],
      limitations: [],
      fileCoverage: ["a.txt"],
    });
    await createFakeAgent(repo.binDir, "sec-fail", {
      recordFile: path.join(repo.tempDir, "sec-fail.json"),
      stderr: "network error",
      exitCode: 1,
    });
    await createFakeAgent(repo.binDir, "arch-ok", {
      recordFile: path.join(repo.tempDir, "arch-ok.json"),
      stdout: passJson,
    });
    await createFakeAgent(repo.binDir, "qual-ok", {
      recordFile: path.join(repo.tempDir, "qual-ok.json"),
      stdout: passJson,
    });

    const env = buildEnvWithBins(repo.binDir, {
      MDW_REVIEW_SECURITY_CMD: "sec-fail",
      MDW_REVIEW_ARCHITECTURE_CMD: "arch-ok",
      MDW_REVIEW_QUALITY_CMD: "qual-ok",
    });

    const res = await runReview({ issue: 302, cwd: repo.repoDir, env });
    assert.equal(res.status, "wait");
    assert.match(res.reason ?? "", /security/);

    const saved = await readRunJson<ReviewReport>(repo.repoDir, 302, "review.json");
    assert.equal(saved?.verdict, "wait");
    assert.equal(saved?.perspectives.length, 3);
    assert.equal(saved?.perspectives.find((p) => p.perspective === "security")?.verdict, "wait");
    assert.equal(saved?.perspectives.find((p) => p.perspective === "architecture")?.verdict, "done");
    assert.equal(saved?.perspectives.find((p) => p.perspective === "quality")?.verdict, "done");
  } finally {
    await repo.cleanup();
  }
});

test("formatAdversarialComment matches mdw-templates.md §5 for PASS and NG without tables", () => {
  const base: AdversarialReport = {
    issue: 1,
    verdict: "done",
    rationale: "全受け入れ条件を確認済み",
    checks: {
      missingAcceptanceCriteria: "なし",
      outOfScopeDrift: "なし",
      testentCoverage: "十分",
      compromiseAcceptability: "許容可",
    },
    findings: [],
    limitations: [],
  };
  const passComment = formatAdversarialComment(base);
  assert.match(passComment, /^## 敵対レビュー結果: PASS/);
  assert.doesNotMatch(passComment, /### 差し戻し指摘/);
  assert.doesNotMatch(passComment, /\| --- \|/);

  const ngComment = formatAdversarialComment({
    ...base,
    verdict: "ng",
    rationale: "境界値テストが欠落",
    checks: { ...base.checks, testentCoverage: "空入力ケース不足" },
    findings: ["空入力時のバリデーションと回帰テストを根本から追加"],
    limitations: ["一部差分切り詰め"],
  });
  assert.match(ngComment, /^## 敵対レビュー結果: NG/);
  assert.match(ngComment, /### 差し戻し指摘/);
  assert.match(ngComment, /空入力時のバリデーション/);
  assert.match(ngComment, /未確認・制限事項: 一部差分切り詰め/);
  assert.doesNotMatch(ngComment, /\| --- \|/);
});
