import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildAgentInvocation,
  invokeAgent,
  SUBSCRIPTION_BLOCKED_API_KEYS,
  tokenizeCommand,
} from "../.mise/tasks/mdw/_lib/agent-client.mts";
import { resolveAgentConfig } from "../.mise/tasks/mdw/_lib/config.mts";
import { buildEnvWithBins, createFakeAgent, type FakeAgentRecord } from "./helpers.mts";

test("tokenizeCommand handles quotes, escapes, and rejects unclosed quotes", () => {
  assert.deepEqual(
    tokenizeCommand(`fnox proxy run --sandbox -- claude -p --tag "a b" --x 'c d'`),
    ["fnox", "proxy", "run", "--sandbox", "--", "claude", "-p", "--tag", "a b", "--x", "c d"],
  );
  assert.throws(() => tokenizeCommand(`claude "unclosed`));
  assert.throws(() => tokenizeCommand("   "));
});

test("buildAgentInvocation supports MDW_<PROVIDER>_CMD, MDW_<ROLE>_CMD, MDW_<ROLE>_<SUBROLE>_CMD and omits --model when unset", () => {
  const providerOverride = resolveAgentConfig(
    {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_CLAUDE_CMD: "custom-claude --flag",
      MDW_CLAUDE_ARGS: "--extra",
    },
    "implement",
  );
  const inv1 = buildAgentInvocation(providerOverride, {});
  assert.equal(inv1.command, "custom-claude");
  assert.deepEqual(inv1.args, ["--flag", "--extra"]);

  const roleOverride = resolveAgentConfig(
    {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_DEFAULT_MODEL: "m1",
      MDW_CLAUDE_CMD: "custom-claude",
      MDW_IMPLEMENT_CMD: "role-claude -p",
    },
    "implement",
  );
  const inv2 = buildAgentInvocation(roleOverride, {});
  assert.equal(inv2.command, "role-claude");
  assert.deepEqual(inv2.args, ["-p", "--model", "m1"]);

  const subRoleOverride = resolveAgentConfig(
    {
      MDW_DEFAULT_PROVIDER: "codex",
      MDW_CODEX_CMD: "provider-codex",
      MDW_REVIEW_CMD: "role-codex",
      MDW_REVIEW_SECURITY_CMD: "subrole-codex",
    },
    "review",
    "security",
  );
  const inv3 = buildAgentInvocation(subRoleOverride, {});
  assert.equal(inv3.command, "subrole-codex");
  assert.deepEqual(inv3.args, []);

  const agyDefault = resolveAgentConfig(
    { MDW_DEFAULT_PROVIDER: "agy" },
    "implement",
  );
  const inv4 = buildAgentInvocation(agyDefault, {});
  assert.equal(inv4.command, "agy");
  assert.deepEqual(inv4.args, ["-p"]);

  const agyWithModel = resolveAgentConfig(
    { MDW_DEFAULT_PROVIDER: "agy", MDW_DEFAULT_MODEL: "m1" },
    "implement",
  );
  const inv5 = buildAgentInvocation(agyWithModel, {});
  assert.equal(inv5.command, "agy");
  assert.deepEqual(inv5.args, ["-p", "--model", "m1"]);
});

test("invokeAgent strips API keys under BILLING=subscription and passes shell metacharacters literally without shell:true", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mdw-agent-"));
  const binDir = path.join(tempDir, "bin");
  await mkdir(binDir, { recursive: true });
  const recordFile = path.join(tempDir, "records.json");
  const sentinelFile = path.join(tempDir, "pwned");

  try {
    await createFakeAgent(binDir, "fake-cli", {
      recordFile,
      stdout: "ok-output",
    });

    const literalArg = `$(touch ${sentinelFile});\`echo bad\``;
    const env = buildEnvWithBins(binDir, {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_DEFAULT_BILLING: "subscription",
      MDW_CLAUDE_CMD: "fake-cli --preset",
      MDW_CLAUDE_ARGS: `'${literalArg}'`,
      ANTHROPIC_API_KEY: "secret-anthropic",
      OPENAI_API_KEY: "secret-openai",
      GEMINI_API_KEY: "secret-gemini",
      GOOGLE_API_KEY: "secret-google",
      CUSTOM_KEEP_VAR: "keep-me",
    });

    const result = await invokeAgent({
      role: "implement",
      prompt: "hello prompt",
      cwd: tempDir,
      root: tempDir,
      env,
    });

    assert.equal(result.stdout, "ok-output");
    const records = JSON.parse(await readFile(recordFile, "utf8")) as FakeAgentRecord[];
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].argv, ["--preset", literalArg]);
    assert.equal(records[0].stdin, "hello prompt");
    for (const key of SUBSCRIPTION_BLOCKED_API_KEYS) {
      assert.equal(records[0].env[key], undefined, `${key} should be stripped`);
    }
    assert.equal(records[0].env.CUSTOM_KEEP_VAR, "keep-me");

    // Ensure sentinel file was never created by a shell
    const { access } = await import("node:fs/promises");
    await assert.rejects(() => access(sentinelFile));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("BILLING=api fails before spawning when API key is missing and succeeds when present", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mdw-api-"));
  const binDir = path.join(tempDir, "bin");
  await mkdir(binDir, { recursive: true });
  const recordFile = path.join(tempDir, "records.json");

  try {
    await createFakeAgent(binDir, "fake-api", {
      recordFile,
      stdout: "api-ok",
    });

    const envMissing = buildEnvWithBins(binDir, {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_DEFAULT_BILLING: "api",
      MDW_CLAUDE_CMD: "fake-api",
      ANTHROPIC_API_KEY: "",
    });
    await assert.rejects(
      () =>
        invokeAgent({
          role: "implement",
          prompt: "test",
          cwd: tempDir,
          root: tempDir,
          env: envMissing,
        }),
      /ANTHROPIC_API_KEY/,
    );
    const { access } = await import("node:fs/promises");
    await assert.rejects(() => access(recordFile));

    const envPresent = buildEnvWithBins(binDir, {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_DEFAULT_BILLING: "api",
      MDW_CLAUDE_CMD: "fake-api",
      ANTHROPIC_API_KEY: "test-key",
    });
    const out = await invokeAgent({
      role: "implement",
      prompt: "test",
      cwd: tempDir,
      root: tempDir,
      env: envPresent,
    });
    assert.equal(out.stdout, "api-ok");
    const records = JSON.parse(await readFile(recordFile, "utf8")) as FakeAgentRecord[];
    assert.equal(records[0].env.ANTHROPIC_API_KEY, "test-key");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
