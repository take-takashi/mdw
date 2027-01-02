import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface TempRepo {
  tempDir: string;
  repoDir: string;
  originDir: string;
  binDir: string;
  cleanup: () => Promise<void>;
}

export interface FakeIssueState {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  labels: string[];
  comments: string[];
}

export interface FakePrState {
  number?: number;
  url?: string;
  state: string;
  title?: string;
  body?: string;
  headRefName?: string;
  headRefOid?: string;
  baseRefName?: string;
  mergeMethod?: string;
  comments?: string[];
}

export interface FakeGhState {
  authOk?: boolean;
  labels?: string[];
  issues: Record<string, FakeIssueState>;
  prs?: Record<string, FakePrState>;
  nextIssueNumber?: number;
  nextPrNumber?: number;
  failMergeReason?: string;
}

export interface FakeAgentRecord {
  argv: string[];
  stdin: string;
  cwd: string;
  env: Record<string, string | undefined>;
}

export function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export async function createTempGitRepo(): Promise<TempRepo> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mdw-test-"));
  const originDir = path.join(tempDir, "origin.git");
  const repoDir = path.join(tempDir, "repo");
  const binDir = path.join(tempDir, "bin");

  const { mkdir } = await import("node:fs/promises");
  await mkdir(originDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  gitSync(originDir, ["init", "--bare", "--initial-branch=main"]);
  gitSync(repoDir, ["init", "--initial-branch=main"]);
  gitSync(repoDir, ["config", "user.name", "MDW Test"]);
  gitSync(repoDir, ["config", "user.email", "mdw-test@example.com"]);

  await writeFile(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  await writeFile(path.join(repoDir, ".gitignore"), "node_modules/\n", "utf8");
  gitSync(repoDir, ["add", "README.md", ".gitignore"]);
  gitSync(repoDir, ["commit", "-m", "initial commit"]);
  gitSync(repoDir, ["remote", "add", "origin", originDir]);
  gitSync(repoDir, ["push", "-u", "origin", "main"]);
  gitSync(repoDir, ["remote", "set-head", "origin", "main"]);

  return {
    tempDir,
    repoDir,
    originDir,
    binDir,
    cleanup: async () => {
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

export async function createFakeGh(
  binDir: string,
  stateFile: string,
  initialState: FakeGhState,
): Promise<{
  readState: () => Promise<FakeGhState>;
  writeState: (state: FakeGhState) => Promise<void>;
}> {
  await writeFile(stateFile, JSON.stringify(initialState, null, 2), "utf8");
  const ghPath = path.join(binDir, "gh");
  const script = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, "utf8"));

function save() {
  writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
}

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function nextNumber(existingKeys, explicit) {
  if (typeof explicit === "number" && explicit > 0) return explicit;
  const max = existingKeys.reduce((acc, key) => {
    const n = Number.parseInt(key, 10);
    return Number.isFinite(n) && n > acc ? n : acc;
  }, 0);
  return max + 1;
}

if (args[0] === "auth" && args[1] === "status") {
  if (state.authOk === false) {
    process.stderr.write("not logged in\\n");
    process.exit(1);
  }
  process.stdout.write("Logged in to github.com\\n");
  process.exit(0);
}

if (args[0] === "label" && args[1] === "create") {
  const name = args[2];
  state.labels = state.labels || [];
  if (!state.labels.includes(name)) state.labels.push(name);
  save();
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "create") {
  state.issues = state.issues || {};
  const num = nextNumber(Object.keys(state.issues), state.nextIssueNumber);
  state.nextIssueNumber = num + 1;
  let title = "";
  let body = "";
  const labels = [];
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "--title") {
      title = args[i + 1] || "";
      i += 1;
    } else if (args[i] === "--body") {
      body = args[i + 1] || "";
      i += 1;
    } else if (args[i] === "--body-file") {
      const target = args[i + 1];
      body = target === "-" ? readStdin() : readFileSync(target, "utf8");
      i += 1;
    } else if (args[i] === "--label") {
      const val = args[i + 1] || "";
      for (const l of val.split(",").filter(Boolean)) {
        if (!labels.includes(l)) labels.push(l);
      }
      i += 1;
    }
  }
  const url = \`https://example.test/issues/\${num}\`;
  state.issues[String(num)] = { number: num, title, body, url, state: "OPEN", labels, comments: [] };
  save();
  process.stdout.write(\`\${url}\\n\`);
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "view") {
  const num = args[2];
  const issue = state.issues?.[num];
  if (!issue) {
    process.stderr.write(\`issue #\${num} not found\\n\`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    number: issue.number,
    title: issue.title,
    body: issue.body,
    url: issue.url,
    state: issue.state,
    labels: issue.labels.map((name) => ({ name })),
  }));
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "edit") {
  const num = args[2];
  const issue = state.issues?.[num];
  if (!issue) {
    process.stderr.write(\`issue #\${num} not found\\n\`);
    process.exit(1);
  }
  for (let i = 3; i < args.length; i += 1) {
    if (args[i] === "--add-label") {
      const list = (args[i + 1] || "").split(",").filter(Boolean);
      for (const name of list) {
        if (!issue.labels.includes(name)) issue.labels.push(name);
      }
      i += 1;
    } else if (args[i] === "--remove-label") {
      const list = (args[i + 1] || "").split(",").filter(Boolean);
      issue.labels = issue.labels.filter((name) => !list.includes(name));
      i += 1;
    }
  }
  save();
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "comment") {
  const num = args[2];
  const issue = state.issues?.[num];
  if (!issue) {
    process.stderr.write(\`issue #\${num} not found\\n\`);
    process.exit(1);
  }
  issue.comments = issue.comments || [];
  let body = "";
  const idx = args.indexOf("--body-file");
  if (idx >= 0 && args[idx + 1] === "-") {
    body = readStdin();
  }
  issue.comments.push(body);
  save();
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "list") {
  state.prs = state.prs || {};
  let headFilter = null;
  let stateFilter = "open";
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "--head") {
      headFilter = args[i + 1];
      i += 1;
    } else if (args[i] === "--state") {
      stateFilter = (args[i + 1] || "open").toLowerCase();
      i += 1;
    }
  }
  const matches = Object.entries(state.prs)
    .map(([key, pr]) => ({
      number: pr.number ?? Number.parseInt(key, 10),
      url: pr.url ?? \`https://example.test/pull/\${key}\`,
      state: pr.state,
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
    }))
    .filter((pr) => {
      if (headFilter && pr.headRefName !== headFilter) return false;
      if (stateFilter !== "all" && pr.state.toLowerCase() !== stateFilter) return false;
      return true;
    });
  process.stdout.write(JSON.stringify(matches));
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "create") {
  state.prs = state.prs || {};
  const num = nextNumber(Object.keys(state.prs), state.nextPrNumber);
  state.nextPrNumber = num + 1;
  let title = "";
  let body = "";
  let baseRefName = "main";
  let headRefName = "";
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "--title") {
      title = args[i + 1] || "";
      i += 1;
    } else if (args[i] === "--base") {
      baseRefName = args[i + 1] || "main";
      i += 1;
    } else if (args[i] === "--head") {
      headRefName = args[i + 1] || "";
      i += 1;
    } else if (args[i] === "--body-file") {
      const target = args[i + 1];
      body = target === "-" ? readStdin() : readFileSync(target, "utf8");
      i += 1;
    }
  }
  const url = \`https://example.test/pull/\${num}\`;
  state.prs[String(num)] = {
    number: num,
    url,
    state: "OPEN",
    title,
    body,
    baseRefName,
    headRefName,
  };
  save();
  process.stdout.write(\`\${url}\\n\`);
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "edit") {
  const num = args[2];
  const pr = state.prs?.[num];
  if (!pr) {
    process.stderr.write(\`pr #\${num} not found\\n\`);
    process.exit(1);
  }
  for (let i = 3; i < args.length; i += 1) {
    if (args[i] === "--title") {
      pr.title = args[i + 1] || "";
      i += 1;
    } else if (args[i] === "--body-file") {
      const target = args[i + 1];
      pr.body = target === "-" ? readStdin() : readFileSync(target, "utf8");
      i += 1;
    }
  }
  save();
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "view") {
  const num = args[2];
  const pr = state.prs?.[num];
  if (!pr) {
    process.stderr.write(\`pr #\${num} not found\\n\`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    number: pr.number ?? Number.parseInt(num, 10),
    url: pr.url ?? \`https://example.test/pull/\${num}\`,
    state: pr.state,
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    baseRefName: pr.baseRefName,
  }));
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "merge") {
  const num = args[2];
  const pr = state.prs?.[num];
  if (!pr) {
    process.stderr.write(\`pr #\${num} not found\\n\`);
    process.exit(1);
  }
  if (state.failMergeReason) {
    process.stderr.write(\`\${state.failMergeReason}\\n\`);
    process.exit(1);
  }
  const method = args.includes("--squash")
    ? "squash"
    : args.includes("--rebase")
      ? "rebase"
      : "merge";
  pr.state = "MERGED";
  pr.mergeMethod = method;
  if (pr.headRefName) {
    const tip = spawnSync("git", ["rev-parse", "--verify", "refs/heads/" + pr.headRefName], { encoding: "utf8" });
    if (tip.status === 0) pr.headRefOid = tip.stdout.trim();
  }
  save();
  process.stdout.write(\`merged pr #\${num} via \${method}\\n\`);
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "comment") {
  const num = args[2];
  const pr = state.prs?.[num];
  if (!pr) {
    process.stderr.write(\`pr #\${num} not found\\n\`);
    process.exit(1);
  }
  pr.comments = pr.comments || [];
  let body = "";
  const idx = args.indexOf("--body-file");
  if (idx >= 0 && args[idx + 1] === "-") {
    body = readStdin();
  }
  pr.comments.push(body);
  save();
  process.exit(0);
}

process.stderr.write(\`unsupported fake gh args: \${args.join(" ")}\\n\`);
process.exit(1);
`;
  await writeFile(ghPath, script, "utf8");
  await chmod(ghPath, 0o755);

  return {
    readState: async () => JSON.parse(await readFile(stateFile, "utf8")) as FakeGhState,
    writeState: async (state: FakeGhState) => {
      await writeFile(stateFile, JSON.stringify(state, null, 2), "utf8");
    },
  };
}

export async function createFakeAgent(
  binDir: string,
  name: string,
  options: {
    recordFile: string;
    controlFile?: string;
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    writeFileRel?: string;
    writeFileContent?: string;
  },
): Promise<string> {
  const scriptPath = path.join(binDir, name);
  const script = `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const recordFile = ${JSON.stringify(options.recordFile)};
const controlFile = ${JSON.stringify(options.controlFile ?? null)};
const defaultStdout = ${JSON.stringify(options.stdout ?? "")};
const defaultStderr = ${JSON.stringify(options.stderr ?? "")};
const defaultExitCode = ${JSON.stringify(options.exitCode ?? 0)};
const defaultWriteRel = ${JSON.stringify(options.writeFileRel ?? null)};
const defaultWriteContent = ${JSON.stringify(options.writeFileContent ?? "")};

const stdin = (() => {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
})();

let records = [];
if (existsSync(recordFile)) {
  records = JSON.parse(readFileSync(recordFile, "utf8"));
}
const callIndex = records.length;
records.push({
  argv: process.argv.slice(2),
  stdin,
  cwd: process.cwd(),
  env: {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    CUSTOM_KEEP_VAR: process.env.CUSTOM_KEEP_VAR,
  },
});
writeFileSync(recordFile, JSON.stringify(records, null, 2), "utf8");

let stdout = defaultStdout;
let stderr = defaultStderr;
let exitCode = defaultExitCode;
let writeRel = defaultWriteRel;
let writeContent = defaultWriteContent;

if (controlFile && existsSync(controlFile)) {
  const rawCtrl = JSON.parse(readFileSync(controlFile, "utf8"));
  const ctrl = Array.isArray(rawCtrl.sequence) && rawCtrl.sequence.length > 0
    ? rawCtrl.sequence[Math.min(callIndex, rawCtrl.sequence.length - 1)]
    : rawCtrl;
  if (ctrl.stdout !== undefined) stdout = ctrl.stdout;
  if (ctrl.stderr !== undefined) stderr = ctrl.stderr;
  if (ctrl.exitCode !== undefined) exitCode = ctrl.exitCode;
  if (ctrl.writeFileRel !== undefined) writeRel = ctrl.writeFileRel;
  if (ctrl.writeFileContent !== undefined) writeContent = ctrl.writeFileContent;
}

if (writeRel) {
  const target = path.join(process.cwd(), writeRel);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, writeContent, "utf8");
}

if (stderr) process.stderr.write(stderr);
if (stdout) process.stdout.write(stdout);
process.exit(exitCode);
`;
  await writeFile(scriptPath, script, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

export function buildEnvWithBins(
  binDir: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    ...extra,
  };
}
