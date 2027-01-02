import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  getCleanupIgnoredPaths,
  getDiffMaxBytes,
  getMaxRewrites,
  loadMdwEnv,
  parseDotEnv,
  resolveAgentConfig,
} from "../.mise/tasks/mdw/_lib/config.mts";

test("parseDotEnv parses comments, exports, quotes, escapes, and empty values", () => {
  const parsed = parseDotEnv(`
# comment line
MDW_DEFAULT_PROVIDER=claude # inline comment
export MDW_DEFAULT_BILLING="subscription"
MDW_CLAUDE_CMD='fnox proxy run --sandbox -- claude -p'
MDW_QUOTED="hello \\"world\\"\\nnext"
MDW_EMPTY=
INVALID-KEY=ignored
`);
  assert.deepEqual(parsed, {
    MDW_DEFAULT_PROVIDER: "claude",
    MDW_DEFAULT_BILLING: "subscription",
    MDW_CLAUDE_CMD: "fnox proxy run --sandbox -- claude -p",
    MDW_QUOTED: 'hello "world"\nnext',
    MDW_EMPTY: "",
  });
});

test("loadMdwEnv applies layer priority: process.env > models.local.env > models.env", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mdw-cfg-"));
  try {
    const mdwDir = path.join(dir, ".mdw");
    await mkdir(mdwDir, { recursive: true });
    await writeFile(
      path.join(mdwDir, "models.env"),
      "MDW_DEFAULT_PROVIDER=claude\nMDW_DEFAULT_MODEL=shared-model\nMDW_MAX_REWRITES=3\n",
      "utf8",
    );
    await writeFile(
      path.join(mdwDir, "models.local.env"),
      "MDW_DEFAULT_MODEL=local-model\nMDW_DEFAULT_BILLING=api\n",
      "utf8",
    );

    const merged = await loadMdwEnv(dir, {
      MDW_DEFAULT_BILLING: "subscription",
      MDW_MAX_REWRITES: "5",
    });

    assert.equal(merged.MDW_DEFAULT_PROVIDER, "claude");
    assert.equal(merged.MDW_DEFAULT_MODEL, "local-model");
    assert.equal(merged.MDW_DEFAULT_BILLING, "subscription");
    assert.equal(merged.MDW_MAX_REWRITES, "5");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveAgentConfig enforces key priority including CMD fallback to provider CMD", () => {
  const env = {
    MDW_DEFAULT_PROVIDER: "claude",
    MDW_DEFAULT_MODEL: "default-model",
    MDW_DEFAULT_BILLING: "subscription",
    MDW_REVIEW_PROVIDER: "codex",
    MDW_REVIEW_SECURITY_MODEL: "sec-model",
    MDW_CODEX_CMD: "wrap codex exec",
    MDW_CODEX_ARGS: "--quiet",
    MDW_REVIEW_ARGS: "--role-flag",
    MDW_REVIEW_SECURITY_ARGS: "--sec-flag",
    MDW_IMPLEMENT_CMD: "wrap impl",
  };

  const secConfig = resolveAgentConfig(env, "review", "security");
  assert.equal(secConfig.provider, "codex");
  assert.equal(secConfig.model, "sec-model");
  assert.equal(secConfig.billing, "subscription");
  assert.equal(secConfig.cmd, "wrap codex exec");
  assert.equal(secConfig.args, "--quiet --role-flag --sec-flag");

  const implConfig = resolveAgentConfig(env, "implement");
  assert.equal(implConfig.provider, "claude");
  assert.equal(implConfig.model, "default-model");
  assert.equal(implConfig.cmd, "wrap impl");
});

test("resolveAgentConfig rejects invalid provider and billing and parses runtime controls", () => {
  assert.throws(() =>
    resolveAgentConfig({ MDW_DEFAULT_PROVIDER: "unknown" }, "implement"),
  );
  assert.throws(() =>
    resolveAgentConfig({ MDW_DEFAULT_BILLING: "free" }, "implement"),
  );

  assert.equal(getMaxRewrites({}), 3);
  assert.equal(getMaxRewrites({ MDW_MAX_REWRITES: "0" }), 0);
  assert.throws(() => getMaxRewrites({ MDW_MAX_REWRITES: "-1" }));

  assert.equal(getDiffMaxBytes({}), 65536);
  assert.equal(getDiffMaxBytes({ MDW_DIFF_MAX_BYTES: "4096" }), 4096);
  assert.throws(() => getDiffMaxBytes({ MDW_DIFF_MAX_BYTES: "0" }));

  assert.deepEqual(
    getCleanupIgnoredPaths({ MDW_WORKTREE_CLEANUP_IGNORED: "node_modules/, .cache\nbuild/" }),
    ["node_modules", ".cache", "build"],
  );
});

test("EFFORT resolves subrole, role and default in order, skipping blank values", () => {
  const env = {
    MDW_DEFAULT_EFFORT: "persistent",
    MDW_REVIEW_EFFORT: "ultracode",
    MDW_REVIEW_SECURITY_EFFORT: "xhigh",
    MDW_REVIEW_QUALITY_EFFORT: "  ",
    MDW_IMPLEMENT_EFFORT: "",
  };
  assert.equal(resolveAgentConfig(env, "review", "security").effort, "xhigh");
  assert.equal(resolveAgentConfig(env, "review", "quality").effort, "ultracode");
  assert.equal(resolveAgentConfig(env, "implement").effort, "persistent");
});

test("EFFORT rejects flags, whitespace, control characters and punctuation", () => {
  for (const value of ["-high", "--flag", "high extra", "high\nfoo", " high", "high\t", "a\0b", "_x", "a.b"]) {
    assert.throws(() => resolveAgentConfig({ MDW_DEFAULT_EFFORT: value }, "docs"), /EFFORT/);
  }
  assert.throws(
    () => resolveAgentConfig({ MDW_REVIEW_SECURITY_EFFORT: "--flag" }, "review", "security"),
    /MDW_REVIEW_SECURITY_EFFORT/,
  );
});
