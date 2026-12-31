import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { resolveMdwRoot } from "../.mise/tasks/mdw/_lib/root.mts";
import {
  ensureWorktreeGitignore,
  loadRunState,
  updateRunState,
  writeRunText,
} from "../.mise/tasks/mdw/_lib/run-store.mts";
import { createTempGitRepo, gitSync } from "./helpers.mts";

test("resolveMdwRoot supports MDW_ROOT override, parent repo, and linked worktree", async () => {
  const repo = await createTempGitRepo();
  try {
    const repoReal = realpathSync(repo.repoDir);

    assert.equal(
      await resolveMdwRoot(repo.repoDir, { MDW_ROOT: repo.tempDir }),
      path.resolve(repo.tempDir),
    );
    assert.equal(await resolveMdwRoot(repo.repoDir, {}), repoReal);

    const wtPath = path.join(repo.repoDir, ".worktree", "issue-1");
    await ensureWorktreeGitignore(repo.repoDir);
    gitSync(repo.repoDir, ["worktree", "add", "-b", "mdw/issue-1", wtPath, "main"]);

    assert.equal(await resolveMdwRoot(wtPath, {}), repoReal);
  } finally {
    await repo.cleanup();
  }
});

test("run-store creates self-ignoring .gitignore files and keeps root git status clean", async () => {
  const repo = await createTempGitRepo();
  try {
    const rootGitignoreBefore = await readFile(path.join(repo.repoDir, ".gitignore"), "utf8");

    await ensureWorktreeGitignore(repo.repoDir);
    await writeRunText(repo.repoDir, 7, "worklog.md", "## memo\n");
    const saved = await updateRunState(repo.repoDir, 7, {
      branch: "mdw/issue-7",
      rewriteCount: 2,
      pausedAt: "2026-12-31T00:00:00.000Z",
    });
    assert.equal(saved.rewriteCount, 2);
    assert.equal(saved.pausedAt, "2026-12-31T00:00:00.000Z");

    const cleared = await updateRunState(repo.repoDir, 7, {
      rewriteCount: 0,
      pausedAt: undefined,
    });
    assert.equal(cleared.rewriteCount, 0);
    assert.equal("pausedAt" in cleared, false);

    const loaded = await loadRunState(repo.repoDir, 7);
    assert.equal(loaded?.branch, "mdw/issue-7");
    assert.equal(
      await readFile(path.join(repo.repoDir, ".mdw", "runs", ".gitignore"), "utf8"),
      "*\n",
    );
    assert.equal(
      await readFile(path.join(repo.repoDir, ".worktree", ".gitignore"), "utf8"),
      "*\n",
    );
    assert.equal(
      await readFile(path.join(repo.repoDir, ".gitignore"), "utf8"),
      rootGitignoreBefore,
    );
    assert.equal(gitSync(repo.repoDir, ["status", "--porcelain"]), "");
  } finally {
    await repo.cleanup();
  }
});
