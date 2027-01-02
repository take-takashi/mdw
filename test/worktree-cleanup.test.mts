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
    const gh = await createFakeGh(repo.binDir, ghStateFile, {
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
    assert.equal(cleaned1.data?.localBranchDeleted, true);
    await assert.rejects(() => access(wt1Path));

    // Case 2: squash-merge style (not git ancestor, but PR state is MERGED)
    const wt2 = await runWorktree({ issue: 32, cwd: repo.repoDir, env });
    const wt2Path = wt2.data!.worktreePath;
    await writeFile(path.join(wt2Path, "squashed.txt"), "sq\n", "utf8");
    gitSync(wt2Path, ["add", "squashed.txt"]);
    gitSync(wt2Path, ["commit", "-m", "feat: squashed change"]);
    await updateRunState(repo.repoDir, 32, { prNumber: 99 });

    const branch = wt2.data!.branch;
    gitSync(wt2Path, ["push", "origin", branch]);
    const headRefOid = gitSync(wt2Path, ["rev-parse", "HEAD"]);
    const state = await gh.readState();
    for (const fields of [
      {},
      { headRefName: "another", headRefOid },
      { headRefName: branch, headRefOid: gitSync(wt2Path, ["rev-parse", "HEAD^"]) },
    ]) {
      state.prs!["99"] = { state: "MERGED", ...fields };
      await gh.writeState(state);
      assert.equal((await runCleanup({ issue: 32, cwd: repo.repoDir, env })).status, "wait");
      assert.equal(gitSync(repo.originDir, ["rev-parse", branch]), headRefOid);
    }
    state.prs!["99"] = { state: "MERGED", headRefName: branch, headRefOid };
    await gh.writeState(state);
    const cleaned2 = await runCleanup({ issue: 32, cwd: repo.repoDir, env });
    assert.equal(cleaned2.status, "done");
    assert.equal(cleaned2.data?.localBranchDeleted, true);
    assert.equal(cleaned2.data?.remoteBranchDeleted, true);
    assert.equal(cleaned2.data?.prMerged, true);
    await assert.rejects(() => access(wt2Path));
  } finally {
    await repo.cleanup();
  }
});

test("mdw:worktree fetches origin without moving local main and respects explicit refs", async (t) => {
  const repo = await createTempGitRepo();
  t.after(repo.cleanup);
  const cwd = repo.repoDir;
  const old = gitSync(cwd, ["rev-parse", "main"]);
  gitSync(cwd, ["tag", "initial"]);
  gitSync(cwd, ["checkout", "-b", "publisher"]);
  gitSync(cwd, ["commit", "--allow-empty", "-m", "remote update"]);
  const latest = gitSync(cwd, ["rev-parse", "HEAD"]);
  gitSync(repo.originDir, ["fetch", cwd, "publisher:main"]);
  gitSync(cwd, ["checkout", "main"]);
  assert.equal(gitSync(cwd, ["rev-parse", "origin/main"]), old);
  await writeFile(path.join(cwd, "README.md"), "in progress");
  const status = gitSync(cwd, ["status", "--porcelain"]);
  for (const [index, base] of [undefined, "main", "initial"].entries()) {
    const result = await runWorktree({ issue: 41 + index, cwd, base });
    assert.equal(result.data?.base, base ?? "origin/main");
    assert.equal(gitSync(result.data!.worktreePath, ["rev-parse", "HEAD"]), base ? old : latest);
  }
  assert.equal(gitSync(cwd, ["rev-parse", "main"]), old);
  assert.equal(gitSync(cwd, ["status", "--porcelain"]), status);
});

for (const mode of ["merged", "already deleted", "force", "diverged", "no origin"]) {
  test(`mdw:cleanup handles ${mode}`, async (t) => {
    const repo = await createTempGitRepo();
    t.after(repo.cleanup);
    const cwd = repo.repoDir;
    const issue = 50;
    if (mode === "no origin") gitSync(cwd, ["remote", "remove", "origin"]);
    const { branch, worktreePath, base } = (await runWorktree({ cwd, issue })).data!;
    assert.equal(base, mode === "no origin" ? "main" : "origin/main");
    gitSync(worktreePath, ["commit", "--allow-empty", "-m", "feature"]);
    if (mode === "no origin") {
      gitSync(cwd, ["merge", branch]);
    } else {
      gitSync(cwd, ["push", "origin", branch]);
      if (mode !== "force") {
        gitSync(repo.originDir, ["update-ref", "refs/heads/main", branch]);
        gitSync(cwd, ["fetch", "origin", "main"]);
        assert.notEqual(gitSync(cwd, ["rev-parse", "main"]), gitSync(cwd, ["rev-parse", "origin/main"]));
      }
      if (mode === "already deleted") gitSync(cwd, ["push", "origin", "--delete", branch]);
      if (mode === "diverged") {
        gitSync(cwd, ["commit", "--allow-empty", "-m", "other"]);
        gitSync(cwd, ["push", "--force", "origin", `HEAD:${branch}`]);
      }
    }
    const result = await runCleanup({ cwd, issue, force: mode === "force" });
    assert.equal(result.status, "done");
    assert.equal(result.data?.localBranchDeleted, true);
    assert.equal(result.data?.remoteBranchDeleted, mode === "force" ? undefined : mode === "merged");
    await assert.rejects(access(worktreePath));
    assert.equal(gitSync(cwd, ["branch", "--list", branch]), "");
    assert.equal(Boolean(gitSync(repo.originDir, ["branch", "--list", branch])),
      mode === "force" || mode === "diverged");
  });
}

test("mdw:worktree validates refs and fetches literal plus-prefixed branches", async (t) => {
  const repo = await createTempGitRepo();
  t.after(repo.cleanup);
  const cwd = repo.repoDir;
  const setHead = (name: string) =>
    gitSync(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${name}`]);
  setHead("-invalid");
  assert.equal((await runWorktree({ cwd, issue: 61 })).data?.base, "origin/main");
  for (const base of ["-invalid", "origin/-invalid", "origin/"]) {
    await assert.rejects(runWorktree({ cwd, issue: 62, base }), /不正/);
  }
  gitSync(repo.originDir, ["branch", "+topic", "main"]);
  setHead("+topic");
  assert.equal((await runWorktree({ cwd, issue: 62 })).data?.base, "origin/+topic");
  assert.equal((await runWorktree({ cwd, issue: 61 })).data?.base, "origin/main");
});

test("mdw:worktree falls back to cached origin then local base when offline", async (t) => {
  const repo = await createTempGitRepo();
  t.after(repo.cleanup);
  const cwd = repo.repoDir;
  gitSync(cwd, ["remote", "set-url", "origin", path.join(repo.tempDir, "missing")]);
  gitSync(cwd, ["remote", "set-head", "origin", "-d"]);
  gitSync(cwd, ["checkout", "--detach"]);
  assert.equal((await runWorktree({ cwd, issue: 63 })).data?.base, "origin/main");
  gitSync(cwd, ["branch", "-dr", "origin/main"]);
  assert.equal((await runWorktree({ cwd, issue: 64 })).data?.base, "main");
});

test("mdw:cleanup checks merge status before recovering a leftover branch", async (t) => {
  const repo = await createTempGitRepo();
  t.after(repo.cleanup);
  const cwd = repo.repoDir;
  const issue = 65;
  const { worktreePath, branch } = (await runWorktree({ cwd, issue })).data!;
  gitSync(worktreePath, ["commit", "--allow-empty", "-m", "pending"]);
  gitSync(cwd, ["worktree", "remove", worktreePath]);
  assert.equal((await runCleanup({ cwd, issue })).status, "wait");
  gitSync(cwd, ["merge", branch]);
  assert.equal((await runCleanup({ cwd, issue })).data?.localBranchDeleted, true);
  assert.equal((await runCleanup({ cwd, issue })).data?.alreadyCleaned, true);
});
