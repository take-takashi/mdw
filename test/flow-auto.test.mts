import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { loadRunState, readRunText, updateRunState } from "../.mise/tasks/mdw/_lib/run-store.mts";
import { run as runAuto } from "../.mise/tasks/mdw/flow/auto.mts";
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

test("mdw:flow:auto runs worktree -> implement -> worklog.md -> mdw:implement:done cleanly", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const agentRecordFile = path.join(repo.tempDir, "agent-records.json");
    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "42": {
          number: 42,
          title: "Phase 1 E2E",
          body: "## 目的\n疎通テスト",
          url: "https://example.test/42",
          state: "OPEN",
          labels: ["enhancement", "mdw:issue:done"],
          comments: [],
        },
      },
    });
    await createFakeAgent(repo.binDir, "fake-claude", {
      recordFile: agentRecordFile,
      stdout: "## 変更方針と判断理由\n- 最小実装を実施\n",
      writeFileRel: "hello.txt",
      writeFileContent: "implemented\n",
    });

    const env = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_CLAUDE_CMD: "fake-claude",
    });
    const gitignoreBefore = await readFile(path.join(repo.repoDir, ".gitignore"), "utf8");

    const res = await runAuto({ issue: 42, cwd: repo.repoDir, env });
    assert.equal(res.status, "done");
    assert.equal(res.data?.lastStep, "implement");

    const worklog = await readRunText(repo.repoDir, 42, "worklog.md");
    assert.match(worklog ?? "", /変更方針と判断理由/);

    const issueState = (await gh.readState()).issues["42"];
    assert.deepEqual(issueState.labels.sort(), ["enhancement", "mdw:implement:done"]);

    const records = JSON.parse(await readFile(agentRecordFile, "utf8")) as FakeAgentRecord[];
    assert.equal(records.length, 1);
    assert.match(records[0].stdin, /共通ルール・禁止事項/);
    assert.match(records[0].stdin, /Issue #42: Phase 1 E2E/);

    assert.equal(await readFile(path.join(repo.repoDir, ".gitignore"), "utf8"), gitignoreBefore);
    assert.equal(gitSync(repo.repoDir, ["status", "--porcelain"]), "");
  } finally {
    await repo.cleanup();
  }
});

test("mdw:flow:auto pauses with mdw:human:wait preserving progress label and resumes at next step", async () => {
  const repo = await createTempGitRepo();
  try {
    const ghStateFile = path.join(repo.tempDir, "gh.json");
    const agentRecordFile = path.join(repo.tempDir, "agent-records.json");
    const controlFile = path.join(repo.tempDir, "agent-ctrl.json");

    const gh = await createFakeGh(repo.binDir, ghStateFile, {
      authOk: true,
      issues: {
        "55": {
          number: 55,
          title: "Pause/Resume Test",
          body: "## 目的\n停止と再開の検証",
          url: "https://example.test/55",
          state: "OPEN",
          labels: ["mdw:issue:done"],
          comments: [],
        },
      },
    });
    await createFakeAgent(repo.binDir, "fake-claude", {
      recordFile: agentRecordFile,
      controlFile,
    });
    await writeFile(
      controlFile,
      JSON.stringify({
        stdout: "MDW_STATUS: WAIT\nMDW_REASON: 仕様の確認が必要です\n\n- 残論点 A\n",
      }),
      "utf8",
    );

    const env = buildEnvWithBins(repo.binDir, {
      MDW_DEFAULT_PROVIDER: "claude",
      MDW_CLAUDE_CMD: "fake-claude",
    });

    // Run 1: worktree completes, implement requests WAIT
    const paused = await runAuto({ issue: 55, cwd: repo.repoDir, env });
    assert.equal(paused.status, "wait");
    assert.match(paused.reason ?? "", /仕様の確認/);

    const issueAfterPause = (await gh.readState()).issues["55"];
    assert.deepEqual(issueAfterPause.labels.sort(), ["mdw:human:wait", "mdw:worktree:done"]);
    assert.equal(issueAfterPause.comments.length, 1);
    assert.match(issueAfterPause.comments[0], /## 自走停止（mdw:human:wait）/);
    assert.match(issueAfterPause.comments[0], /`mdw:worktree:done`/);

    const stateAfterPause = await loadRunState(repo.repoDir, 55);
    assert.ok(stateAfterPause?.pausedAt);
    await updateRunState(repo.repoDir, 55, { rewriteCount: 2 });

    // Run 2 while wait label is present: aborts safely without calling agent again
    const blocked = await runAuto({ issue: 55, cwd: repo.repoDir, env });
    assert.equal(blocked.status, "wait");
    assert.equal(
      (JSON.parse(await readFile(agentRecordFile, "utf8")) as FakeAgentRecord[]).length,
      1,
    );

    // Clear wait label and resume -> skips worktree, resets rewriteCount, runs implement
    await runLabel({ issue: 55, clearWait: true, cwd: repo.repoDir, env });
    await writeFile(
      controlFile,
      JSON.stringify({ stdout: "## 変更方針と判断理由\n- 再開後に実装完了\n" }),
      "utf8",
    );

    const resumed = await runAuto({ issue: 55, cwd: repo.repoDir, env });
    assert.equal(resumed.status, "done");
    assert.equal(resumed.data?.lastStep, "implement");

    const finalState = await loadRunState(repo.repoDir, 55);
    assert.equal(finalState?.rewriteCount, 0);
    assert.equal(finalState?.pausedAt, undefined);
    assert.deepEqual((await gh.readState()).issues["55"].labels, ["mdw:implement:done"]);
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
