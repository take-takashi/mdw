import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { updateRunState } from "../.mise/tasks/mdw/_lib/run-store.mts";
import { run as runCleanup } from "../.mise/tasks/mdw/cleanup.mts";
import { run as runWorktree } from "../.mise/tasks/mdw/worktree.mts";
import { buildEnvWithBins, createFakeGh, createTempGitRepo, gitSync } from "./helpers.mts";

test("mdw:worktree creates, reuses idempotently, and preserves worktree on setup failure", async () => {
  const repo = await createTempGitRepo();
  try {
    const first = await runWorktree({ issue: 21, cwd: repo.repoDir, env: process.env });
    assert.equal(first.status, "done");
    assert.equal(first.data?.reused, false);
    const wtPath = first.data!.worktreePath;

    const reused = await runWorktree({ issue: 21, cwd: repo.repoDir, env: process.env });
    assert.equal(reused.status, "done");
    assert.equal(reused.data?.reused, true);
    assert.equal(reused.data?.worktreePath, wtPath);

    const failSetup = await runWorktree({
      issue: 22,
      cwd: repo.repoDir,
      env: { ...process.env, MDW_WORKTREE_SETUP_CMD: "node -e 'process.exit(1)'" },
    });
    assert.equal(failSetup.status, "wait");
    assert.equal(failSetup.data?.setupFailed, true);
    await access(failSetup.data!.worktreePath);
  } finally {
    await repo.cleanup();
  }
});

test("mdw:cleanup guards dirty/unmerged worktrees and removes after git merge or PR MERGED", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {},
      prs: { "99": { state: "MERGED" } },
    });
    const env = buildEnvWithBins(repo.binDir);

    // Case 1: dirty and unmerged -> blocked, then git merge -> cleaned
    const wt1 = await runWorktree({ issue: 31, cwd: repo.repoDir, env });
    const wt1Path = wt1.data!.worktreePath;
    await writeFile(path.join(wt1Path, "feature.txt"), "hello\n", "utf8");

    const dirtyRes = await runCleanup({ issue: 31, cwd: repo.repoDir, env });
    assert.equal(dirtyRes.status, "wait");
    assert.match(dirtyRes.reason ?? "", /未コミット/);

    gitSync(wt1Path, ["add", "feature.txt"]);
    gitSync(wt1Path, ["commit", "-m", "feat: add feature"]);

    const unmergedRes = await runCleanup({ issue: 31, cwd: repo.repoDir, env });
    assert.equal(unmergedRes.status, "wait");
    assert.match(unmergedRes.reason ?? "", /未マージ/);

    gitSync(repo.repoDir, ["merge", "--no-ff", "mdw/issue-31", "-m", "merge issue-31"]);
    const cleaned1 = await runCleanup({ issue: 31, cwd: repo.repoDir, env });
    assert.equal(cleaned1.status, "done");
    await assert.rejects(() => access(wt1Path));

    // Case 2: squash-merge style (not git ancestor, but PR state is MERGED)
    const wt2 = await runWorktree({ issue: 32, cwd: repo.repoDir, env });
    const wt2Path = wt2.data!.worktreePath;
    await writeFile(path.join(wt2Path, "squashed.txt"), "sq\n", "utf8");
    gitSync(wt2Path, ["add", "squashed.txt"]);
    gitSync(wt2Path, ["commit", "-m", "feat: squashed change"]);
    await updateRunState(repo.repoDir, 32, { prNumber: 99 });

    const cleaned2 = await runCleanup({ issue: 32, cwd: repo.repoDir, env });
    assert.equal(cleaned2.status, "done");
    assert.equal(cleaned2.data?.prMerged, true);
    await assert.rejects(() => access(wt2Path));
  } finally {
    await repo.cleanup();
  }
});
