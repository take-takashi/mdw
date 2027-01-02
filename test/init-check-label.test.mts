import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { run as runCheck } from "../.mise/tasks/mdw/check.mts";
import { run as runInit } from "../.mise/tasks/mdw/init.mts";
import { run as runLabel } from "../.mise/tasks/mdw/label.mts";
import {
  buildEnvWithBins,
  createFakeAgent,
  createFakeGh,
  createTempGitRepo,
  type FakeAgentRecord,
} from "./helpers.mts";

test("mdw:init supports --dry-run, non-destructive skip, --force, and never alters root files", async () => {
  const repo = await createTempGitRepo();
  try {
    const rootMisePath = path.join(repo.repoDir, "mise.toml");
    const rootAgentsPath = path.join(repo.repoDir, "AGENTS.md");
    const rootGitignorePath = path.join(repo.repoDir, ".gitignore");
    await writeFile(rootMisePath, "[tools]\nnode = \"22\"\n", "utf8");
    await writeFile(rootAgentsPath, "# Agents\n", "utf8");
    const originalGitignore = await readFile(rootGitignorePath, "utf8");

    const dry = await runInit({ cwd: repo.repoDir, dryRun: true, env: process.env });
    assert.equal(dry.status, "done");
    assert.equal(dry.data?.created.length, 3);
    await assert.rejects(() => access(path.join(repo.repoDir, ".mdw", "models.env")));

    const first = await runInit({ cwd: repo.repoDir, env: process.env });
    assert.equal(first.status, "done");
    assert.equal(first.data?.created.length, 3);

    const modelsEnvPath = path.join(repo.repoDir, ".mdw", "models.env");
    const template = await readFile(modelsEnvPath, "utf8");
    assert.match(template, /^# MDW_DEFAULT_EFFORT=/m);
    assert.match(template, /^# MDW_IMPLEMENT_EFFORT=/m);
    await writeFile(modelsEnvPath, "MDW_DEFAULT_PROVIDER=codex\n", "utf8");

    const second = await runInit({ cwd: repo.repoDir, env: process.env });
    assert.equal(second.data?.skipped.includes(path.join(".mdw", "models.env")), true);
    assert.equal(await readFile(modelsEnvPath, "utf8"), "MDW_DEFAULT_PROVIDER=codex\n");

    const forced = await runInit({ cwd: repo.repoDir, force: true, env: process.env });
    assert.equal(forced.data?.overwritten.length, 3);
    assert.match(await readFile(modelsEnvPath, "utf8"), /MDW_DEFAULT_PROVIDER=claude/);

    assert.equal(await readFile(rootMisePath, "utf8"), "[tools]\nnode = \"22\"\n");
    assert.equal(await readFile(rootAgentsPath, "utf8"), "# Agents\n");
    assert.equal(await readFile(rootGitignorePath, "utf8"), originalGitignore);
  } finally {
    await repo.cleanup();
  }
});

test("mdw:check reports done when ready and wait when CLI or API key is missing", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    await createFakeGh(repo.binDir, ghStateFile, { authOk: true, issues: {} });
    await createFakeAgent(repo.binDir, "ok-agent", {
      recordFile: path.join(repo.tempDir, "agent.json"),
    });

    const okEnv = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_DEFAULT_BILLING: "subscription",
      MDW_CLAUDE_CMD: "ok-agent",
    });
    const detail = "provider=claude, billing=subscription, cmd=ok-agent";
    for (const effort of ["", "medium", "-high", "--flag", "high extra", "high\nfoo"]) {
      const result = await runCheck({
        cwd: repo.repoDir,
        role: "implement",
        env: { ...okEnv, MDW_DEFAULT_EFFORT: "", MDW_IMPLEMENT_EFFORT: effort },
      });
      const agent = result.data?.checks.find((c) => c.name === "agent:implement");
      if (effort === "" || effort === "medium") {
        assert.equal(result.status, "done");
        assert.equal(agent?.detail, effort ? `${detail}, effort=medium` : detail);
      } else {
        assert.equal(result.status, "wait");
        assert.equal(agent?.ok, false);
        assert.match(agent.detail, /MDW_IMPLEMENT_EFFORT/);
      }
    }

    const review = await runCheck({
      cwd: repo.repoDir,
      role: "review",
      env: { ...okEnv, MDW_REVIEW_SECURITY_EFFORT: "--flag" },
    });
    assert.equal(review.status, "wait");
    const reviewAgent = review.data?.checks.find((c) => c.name === "agent:review");
    assert.equal(reviewAgent?.ok, false);
    assert.match(reviewAgent.detail, /MDW_REVIEW_SECURITY_EFFORT/);

    const badEnv = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_DEFAULT_BILLING: "api",
      MDW_CLAUDE_CMD: "missing-agent-binary",
      ANTHROPIC_API_KEY: "",
    });
    const badRes = await runCheck({ cwd: repo.repoDir, role: "implement", env: badEnv });
    assert.equal(badRes.status, "wait");
  } finally {
    await repo.cleanup();
  }
});

test("mdw:check checks agy login --status once per binary for subscription billing and supports wrappers", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    await createFakeGh(repo.binDir, ghStateFile, { authOk: true, issues: {} });

    const agyRecordFile = path.join(repo.tempDir, "agy-ok.json");
    await createFakeAgent(repo.binDir, "fake-agy", {
      recordFile: agyRecordFile,
      stdout: "Logged in as dev@example.com\n",
      exitCode: 0,
    });

    // All 5 roles (--role omitted): agy_auth runs once and strips API keys
    const allRolesEnv = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "agy",
      MDW_DEFAULT_BILLING: "subscription",
      MDW_AGY_CMD: "fake-agy --input-format stream-json --output-format stream-json",
      GEMINI_API_KEY: "should-be-stripped",
      GOOGLE_API_KEY: "should-be-stripped",
    });
    const allRolesRes = await runCheck({ cwd: repo.repoDir, env: allRolesEnv });
    assert.equal(allRolesRes.status, "done");
    const agyChecks = (allRolesRes.data?.checks ?? []).filter((c) => c.name.startsWith("agy_auth"));
    assert.equal(agyChecks.length, 1);
    assert.deepEqual(agyChecks[0], {
      name: "agy_auth",
      ok: true,
      detail: "Logged in as dev@example.com",
    });

    const records = JSON.parse(await readFile(agyRecordFile, "utf8")) as FakeAgentRecord[];
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].argv, ["login", "--status"]);
    assert.equal(records[0].env.GEMINI_API_KEY, undefined);
    assert.equal(records[0].env.GOOGLE_API_KEY, undefined);

    // Wrapper with "--": executes <fake-agy> login --status directly
    const wrapperRecordFile = path.join(repo.tempDir, "wrapper.json");
    const wrappedAgyRecordFile = path.join(repo.tempDir, "wrapped-agy.json");
    await createFakeAgent(repo.binDir, "wrapper", {
      recordFile: wrapperRecordFile,
      exitCode: 1,
    });
    await createFakeAgent(repo.binDir, "wrapped-agy", {
      recordFile: wrappedAgyRecordFile,
      stdout: "",
      exitCode: 0,
    });

    const wrapperEnv = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "agy",
      MDW_DEFAULT_BILLING: "subscription",
      MDW_AGY_CMD: "wrapper --sandbox -- wrapped-agy --input-format stream-json --output-format stream-json",
    });
    const wrapperRes = await runCheck({ cwd: repo.repoDir, role: "implement", env: wrapperEnv });
    assert.equal(wrapperRes.status, "done");
    const wrappedAgyCheck = (wrapperRes.data?.checks ?? []).find((c) => c.name === "agy_auth");
    assert.deepEqual(wrappedAgyCheck, {
      name: "agy_auth",
      ok: true,
      detail: "認証済み",
    });
    await assert.rejects(() => access(wrapperRecordFile));
    const wrappedRecords = JSON.parse(
      await readFile(wrappedAgyRecordFile, "utf8"),
    ) as FakeAgentRecord[];
    assert.equal(wrappedRecords.length, 1);
    assert.deepEqual(wrappedRecords[0].argv, ["login", "--status"]);

    // Multiple distinct agy binaries across roles: checked once each with distinct names
    const multiBinA = path.join(repo.tempDir, "agy-a.json");
    const multiBinB = path.join(repo.tempDir, "agy-b.json");
    await createFakeAgent(repo.binDir, "fake-agy-a", {
      recordFile: multiBinA,
      stdout: "account-a\n",
      exitCode: 0,
    });
    await createFakeAgent(repo.binDir, "fake-agy-b", {
      recordFile: multiBinB,
      stdout: "account-b\n",
      exitCode: 0,
    });
    const multiEnv = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "agy",
      MDW_DEFAULT_BILLING: "subscription",
      MDW_AGY_CMD: "fake-agy-a",
      MDW_DOCS_CMD: "fake-agy-b",
    });
    const multiRes = await runCheck({ cwd: repo.repoDir, env: multiEnv });
    assert.equal(multiRes.status, "done");
    const multiChecks = (multiRes.data?.checks ?? []).filter((c) => c.name.startsWith("agy_auth"));
    assert.deepEqual(multiChecks, [
      { name: "agy_auth:fake-agy-a", ok: true, detail: "account-a" },
      { name: "agy_auth:fake-agy-b", ok: true, detail: "account-b" },
    ]);
    assert.equal((JSON.parse(await readFile(multiBinA, "utf8")) as FakeAgentRecord[]).length, 1);
    assert.equal((JSON.parse(await readFile(multiBinB, "utf8")) as FakeAgentRecord[]).length, 1);
  } finally {
    await repo.cleanup();
  }
});

test("mdw:check reports wait on agy auth failure and skips agy_auth for api billing, other providers, or missing binaries", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    await createFakeGh(repo.binDir, ghStateFile, { authOk: true, issues: {} });

    // Non-zero exit from agy login --status -> wait with agy_auth in reason
    const failRecordFile = path.join(repo.tempDir, "agy-fail.json");
    await createFakeAgent(repo.binDir, "fail-agy", {
      recordFile: failRecordFile,
      stderr: "Not logged in\n",
      exitCode: 1,
    });
    const failEnv = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "agy",
      MDW_DEFAULT_BILLING: "subscription",
      MDW_AGY_CMD: "fail-agy",
    });
    const failRes = await runCheck({ cwd: repo.repoDir, role: "implement", env: failEnv });
    assert.equal(failRes.status, "wait");
    assert.match(failRes.reason ?? "", /agy_auth/);
    const failCheck = (failRes.data?.checks ?? []).find((c) => c.name === "agy_auth");
    assert.deepEqual(failCheck, {
      name: "agy_auth",
      ok: false,
      detail: "Not logged in",
    });

    // provider=agy, billing=api -> agy_auth skipped and binary not invoked
    const apiRecordFile = path.join(repo.tempDir, "agy-api.json");
    await createFakeAgent(repo.binDir, "api-agy", {
      recordFile: apiRecordFile,
      exitCode: 1,
    });
    const apiEnv = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "agy",
      MDW_DEFAULT_BILLING: "api",
      MDW_AGY_CMD: "api-agy",
      GEMINI_API_KEY: "test-gemini-key",
    });
    const apiRes = await runCheck({ cwd: repo.repoDir, role: "implement", env: apiEnv });
    assert.equal(apiRes.status, "done");
    assert.equal(
      (apiRes.data?.checks ?? []).some((c) => c.name.startsWith("agy_auth")),
      false,
    );
    await assert.rejects(() => access(apiRecordFile));

    // provider=claude / codex (billing=subscription) -> agy_auth skipped
    const otherRecordFile = path.join(repo.tempDir, "other-agent.json");
    await createFakeAgent(repo.binDir, "other-agent", {
      recordFile: otherRecordFile,
      exitCode: 1,
    });
    for (const provider of ["claude", "codex"] as const) {
      const env = buildEnvWithBins(repo.binDir, {
        MDW_DEFAULT_PROVIDER: provider,
        MDW_DEFAULT_BILLING: "subscription",
        [`MDW_${provider.toUpperCase()}_CMD`]: "other-agent",
      });
      const res = await runCheck({ cwd: repo.repoDir, role: "implement", env });
      assert.equal(res.status, "done");
      assert.equal(
        (res.data?.checks ?? []).some((c) => c.name.startsWith("agy_auth")),
        false,
      );
    }
    await assert.rejects(() => access(otherRecordFile));

    // Missing agy binary -> agent:implement is ok:false, no agy_auth crash
    const missingEnv = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "agy",
      MDW_DEFAULT_BILLING: "subscription",
      MDW_AGY_CMD: "nonexistent-agy-cli",
    });
    const missingRes = await runCheck({ cwd: repo.repoDir, role: "implement", env: missingEnv });
    assert.equal(missingRes.status, "wait");
    const missingAgentCheck = (missingRes.data?.checks ?? []).find(
      (c) => c.name === "agent:implement",
    );
    assert.equal(missingAgentCheck?.ok, false);
    assert.equal(
      (missingRes.data?.checks ?? []).some((c) => c.name.startsWith("agy_auth")),
      false,
    );

    // Existing wrapper pointing to missing agy target -> agy_auth ok:false without crash
    const wrapperRecordFile = path.join(repo.tempDir, "wrapper-missing-target.json");
    await createFakeAgent(repo.binDir, "ok-wrapper", {
      recordFile: wrapperRecordFile,
      exitCode: 0,
    });
    const missingTargetEnv = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "agy",
      MDW_DEFAULT_BILLING: "subscription",
      MDW_AGY_CMD: "ok-wrapper --sandbox -- nonexistent-target-agy",
    });
    const missingTargetRes = await runCheck({
      cwd: repo.repoDir,
      role: "implement",
      env: missingTargetEnv,
    });
    assert.equal(missingTargetRes.status, "wait");
    assert.match(missingTargetRes.reason ?? "", /agy_auth/);
    const missingTargetCheck = (missingTargetRes.data?.checks ?? []).find(
      (c) => c.name === "agy_auth",
    );
    assert.equal(missingTargetCheck?.ok, false);
  } finally {
    await repo.cleanup();
  }
});

test("mdw:label keeps non-mdw labels, preserves progress label on --wait, and clears only wait", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "10": {
          number: 10,
          title: "Label test",
          body: "",
          url: "https://example.test/10",
          state: "OPEN",
          labels: ["bug", "mdw:issue:done"],
          comments: [],
        },
      },
    });
    const env = buildEnvWithBins(repo.binDir);

    await runLabel({ issue: 10, set: "mdw:worktree:done", cwd: repo.repoDir, env });
    assert.deepEqual((await gh.readState()).issues["10"].labels.sort(), [
      "bug",
      "mdw:worktree:done",
    ]);

    await runLabel({ issue: 10, wait: true, cwd: repo.repoDir, env });
    assert.deepEqual((await gh.readState()).issues["10"].labels.sort(), [
      "bug",
      "mdw:human:wait",
      "mdw:worktree:done",
    ]);

    // --set keeps mdw:human:wait and non-mdw labels
    await runLabel({ issue: 10, set: "mdw:implement:done", cwd: repo.repoDir, env });
    assert.deepEqual((await gh.readState()).issues["10"].labels.sort(), [
      "bug",
      "mdw:human:wait",
      "mdw:implement:done",
    ]);

    await runLabel({ issue: 10, clearWait: true, cwd: repo.repoDir, env });
    assert.deepEqual((await gh.readState()).issues["10"].labels.sort(), [
      "bug",
      "mdw:implement:done",
    ]);
  } finally {
    await repo.cleanup();
  }
});
