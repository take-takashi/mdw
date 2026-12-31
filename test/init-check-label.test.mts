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
    const okRes = await runCheck({ cwd: repo.repoDir, role: "implement", env: okEnv });
    assert.equal(okRes.status, "done");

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
