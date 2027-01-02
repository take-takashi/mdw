import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
}

export interface IssueInfo {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  labels: string[];
}

export interface EnsureLabelOptions extends ExecOptions {
  color?: string;
  description?: string;
}

export function execCommand(
  command: string,
  args: readonly string[],
  options: ExecOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let killHandle: NodeJS.Timeout | undefined;

    const clearTimers = () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      if (killHandle) {
        clearTimeout(killHandle);
        killHandle = undefined;
      }
    };

    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killHandle = setTimeout(() => {
          child.kill("SIGKILL");
        }, 5000);
        killHandle.unref();
      }, options.timeoutMs);
      timeoutHandle.unref();
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.stdin.on("error", () => {
      // Child may exit before consuming all stdin (e.g. EPIPE).
    });

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      reject(new Error(`コマンド起動に失敗しました (${command}): ${error.message}`));
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? (timedOut ? 124 : 1),
        timedOut,
      });
    });

    if (options.input !== undefined) {
      child.stdin.end(options.input, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

export async function execCommandChecked(
  command: string,
  args: readonly string[],
  options: ExecOptions = {},
): Promise<CommandResult> {
  const result = await execCommand(command, args, options);
  if (result.timedOut) {
    throw new Error(`コマンドがタイムアウトしました: ${command} ${args.join(" ")}`);
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exitCode=${result.exitCode}`;
    throw new Error(`コマンドが失敗しました (${command} ${args.join(" ")}): ${detail}`);
  }
  return result;
}

export function runGit(
  args: readonly string[],
  options: ExecOptions = {},
): Promise<CommandResult> {
  return execCommand("git", args, options);
}

export function runGh(
  args: readonly string[],
  options: ExecOptions = {},
): Promise<CommandResult> {
  return execCommand("gh", args, options);
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) {
      return false;
    }
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function commandExists(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!bin) {
    return false;
  }
  if (bin.includes(path.sep) || (path.sep === "\\" && bin.includes("/"))) {
    return isExecutableFile(path.resolve(bin));
  }
  const pathValue = env.PATH ?? "";
  const dirs = pathValue.split(path.delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    if (await isExecutableFile(path.join(dir, bin))) {
      return true;
    }
  }
  return false;
}

export async function getIssue(
  issue: number,
  options: ExecOptions = {},
): Promise<IssueInfo> {
  const result = await execCommandChecked(
    "gh",
    ["issue", "view", String(issue), "--json", "number,title,body,url,state,labels"],
    options,
  );
  const parsed = JSON.parse(result.stdout) as {
    number: number;
    title: string;
    body?: string;
    url: string;
    state: string;
    labels?: Array<string | { name?: string }>;
  };
  const labels = (parsed.labels ?? [])
    .map((entry) => (typeof entry === "string" ? entry : entry.name ?? ""))
    .filter((name) => name.length > 0);

  return {
    number: parsed.number,
    title: parsed.title,
    body: parsed.body ?? "",
    url: parsed.url,
    state: parsed.state,
    labels,
  };
}

export async function addIssueComment(
  issue: number,
  body: string,
  options: ExecOptions = {},
): Promise<void> {
  await execCommandChecked(
    "gh",
    ["issue", "comment", String(issue), "--body-file", "-"],
    { ...options, input: body },
  );
}

function defaultLabelColor(name: string): string {
  if (name === "mdw:human:wait") {
    return "fbca04";
  }
  if (name.endsWith(":done")) {
    return "0e8a16";
  }
  if (name.endsWith(":ng")) {
    return "d93f0b";
  }
  return "1d76db";
}

export async function ensureLabelExists(
  name: string,
  options: EnsureLabelOptions = {},
): Promise<void> {
  const color = options.color ?? defaultLabelColor(name);
  const description = options.description ?? `MDW workflow label: ${name}`;
  const result = await runGh(
    ["label", "create", name, "--force", "--color", color, "--description", description],
    options,
  );
  if (result.exitCode === 0) {
    return;
  }
  const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (combined.includes("already exists")) {
    return;
  }
  throw new Error(
    `ラベル作成に失敗しました (${name}): ${result.stderr.trim() || result.stdout.trim() || `exitCode=${result.exitCode}`}`,
  );
}

export type MergeMethod = "merge" | "squash" | "rebase";

export interface PrInfo {
  number: number;
  url: string;
  state: string;
  headRefName?: string;
  baseRefName?: string;
}

export interface CreateIssueInput {
  title: string;
  body: string;
  labels?: readonly string[];
}

export interface CreatePrInput {
  title: string;
  body: string;
  base: string;
  head: string;
  draft?: boolean;
}

function parseTrailingNumberFromUrl(url: string, kind: "issues" | "pull"): number | undefined {
  const regex = new RegExp(`/${kind}/([1-9]\\d*)\\b`);
  const match = url.match(regex);
  if (!match) {
    return undefined;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export async function createIssue(
  input: CreateIssueInput,
  options: ExecOptions = {},
): Promise<{ number: number; url: string }> {
  const labels = [...new Set((input.labels ?? []).map((label) => label.trim()).filter(Boolean))];
  for (const label of labels) {
    if (label.startsWith("mdw:")) {
      await ensureLabelExists(label, options);
    }
  }

  const args = ["issue", "create", "--title", input.title, "--body-file", "-"];
  for (const label of labels) {
    args.push("--label", label);
  }
  const result = await execCommandChecked("gh", args, { ...options, input: input.body });
  const url = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^https?:\/\//.test(line));
  if (!url) {
    throw new Error(`gh issue create の出力から URL を取得できませんでした: ${result.stdout.trim()}`);
  }
  const number = parseTrailingNumberFromUrl(url, "issues");
  if (!number) {
    throw new Error(`Issue URL から番号を解析できませんでした: ${url}`);
  }
  return { number, url };
}

export async function findPrByBranch(
  branch: string,
  options: ExecOptions = {},
): Promise<PrInfo | undefined> {
  const result = await execCommandChecked(
    "gh",
    [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "open",
      "--json",
      "number,url,state,headRefName,baseRefName",
    ],
    options,
  );
  const parsed = JSON.parse(result.stdout) as PrInfo[];
  return parsed[0];
}

export async function getPr(
  prNumber: number,
  options: ExecOptions = {},
): Promise<PrInfo> {
  const result = await execCommandChecked(
    "gh",
    ["pr", "view", String(prNumber), "--json", "number,url,state,headRefName,baseRefName"],
    options,
  );
  return JSON.parse(result.stdout) as PrInfo;
}

export async function createPr(
  input: CreatePrInput,
  options: ExecOptions = {},
): Promise<{ number: number; url: string }> {
  const args = [
    "pr",
    "create",
    "--title",
    input.title,
    "--base",
    input.base,
    "--head",
    input.head,
    ...(input.draft ? ["--draft"] : []),
    "--body-file",
    "-",
  ];
  const result = await execCommandChecked("gh", args, { ...options, input: input.body });
  const url = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^https?:\/\//.test(line));
  if (!url) {
    throw new Error(`gh pr create の出力から URL を取得できませんでした: ${result.stdout.trim()}`);
  }
  const number = parseTrailingNumberFromUrl(url, "pull");
  if (!number) {
    throw new Error(`PR URL から番号を解析できませんでした: ${url}`);
  }
  return { number, url };
}

export async function editPr(
  prNumber: number,
  input: { title?: string; body?: string },
  options: ExecOptions = {},
): Promise<void> {
  const args = ["pr", "edit", String(prNumber)];
  if (input.title !== undefined) {
    args.push("--title", input.title);
  }
  const execOpts: ExecOptions = { ...options };
  if (input.body !== undefined) {
    args.push("--body-file", "-");
    execOpts.input = input.body;
  }
  await execCommandChecked("gh", args, execOpts);
}

export async function mergePr(
  prNumber: number,
  method: MergeMethod,
  options: ExecOptions = {},
): Promise<CommandResult> {
  // Do NOT pass --delete-branch so linked worktree checkout stays intact until mdw:cleanup runs.
  return runGh(["pr", "merge", String(prNumber), `--${method}`], options);
}

export async function addPrComment(
  prNumber: number,
  body: string,
  options: ExecOptions = {},
): Promise<void> {
  await execCommandChecked(
    "gh",
    ["pr", "comment", String(prNumber), "--body-file", "-"],
    { ...options, input: body },
  );
}

export function isSafeBaseRef(ref: string): boolean {
  const name = ref.replace(/^(?:refs\/remotes\/origin|refs\/heads|origin)\//, "");
  return name.length > 0 && !name.startsWith("-") && !/[\s\x00-\x1f\x7f:]/.test(name);
}
