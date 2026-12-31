import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDiffMaxBytes, loadMdwEnv } from "./config.mts";
import { runGit, type IssueInfo } from "./git.mts";
import { getPromptsDir } from "./root.mts";
import { writeRunJson, writeRunText } from "./run-store.mts";

export interface DiffSnapshot {
  baseRef: string;
  mergeBase: string;
  changedFiles: string[];
  diffText: string;
  totalBytes: number;
  maxBytes: number;
  truncated: boolean;
  truncatedFiles: string[];
}

export interface SharedContextMeta {
  baseRef: string;
  mergeBase: string;
  changedFiles: string[];
  totalBytes: number;
  maxBytes: number;
  truncated: boolean;
  truncatedFiles: string[];
}

export interface SharedContextSnapshot {
  content: string;
  meta: SharedContextMeta;
  path: string;
}

async function readOptionalText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return undefined;
    }
    throw error;
  }
}

export async function loadPromptFile(root: string, relativePath: string): Promise<string> {
  const fromRoot = await readOptionalText(path.join(getPromptsDir(root), relativePath));
  if (fromRoot !== undefined) {
    return fromRoot;
  }
  const bundledPromptsDir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "prompts",
  );
  const fromBundle = await readOptionalText(path.join(bundledPromptsDir, relativePath));
  if (fromBundle !== undefined) {
    return fromBundle;
  }
  throw new Error(`プロンプトファイルが見つかりません: ${relativePath}`);
}

export async function readIntentDoc(
  worktreePath: string | undefined,
  root: string,
): Promise<string | undefined> {
  if (worktreePath) {
    const fromWorktree = await readOptionalText(path.join(worktreePath, "docs", "intent.md"));
    if (fromWorktree !== undefined) {
      return fromWorktree;
    }
  }
  return readOptionalText(path.join(root, "docs", "intent.md"));
}

async function resolveMergeBase(
  worktreePath: string,
  baseRef: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const candidates = baseRef.startsWith("origin/") ? [baseRef] : [baseRef, `origin/${baseRef}`];
  for (const candidate of candidates) {
    const result = await runGit(["merge-base", candidate, "HEAD"], { cwd: worktreePath, env });
    if (result.exitCode === 0 && result.stdout.trim().length > 0) {
      return result.stdout.trim();
    }
  }
  return baseRef;
}

function splitDiffIntoSections(fullDiff: string): Array<{ file: string; text: string }> {
  if (!fullDiff.trim()) {
    return [];
  }
  const lines = fullDiff.split("\n");
  const sections: Array<{ file: string; lines: string[] }> = [];
  let current: { file: string; lines: string[] } | undefined;

  for (const line of lines) {
    const headerMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (headerMatch) {
      if (current) {
        sections.push(current);
      }
      current = { file: headerMatch[2], lines: [line] };
      continue;
    }
    if (!current) {
      current = { file: "", lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current) {
    sections.push(current);
  }
  return sections.map((section) => ({
    file: section.file,
    text: section.lines.join("\n"),
  }));
}

function truncateDiffByBytes(
  fullDiff: string,
  maxBytes: number,
  fallbackFiles: string[],
): { diffText: string; totalBytes: number; truncated: boolean; truncatedFiles: string[] } {
  const normalized = fullDiff.replace(/\r\n/g, "\n").trimEnd();
  const totalBytes = Buffer.byteLength(normalized, "utf8");
  if (totalBytes <= maxBytes) {
    return {
      diffText: normalized,
      totalBytes,
      truncated: false,
      truncatedFiles: [],
    };
  }

  const lines = normalized.split("\n");
  const keptLines: string[] = [];
  let usedBytes = 0;
  let cutIndex = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const addedBytes = Buffer.byteLength(keptLines.length === 0 ? line : `\n${line}`, "utf8");
    if (usedBytes + addedBytes > maxBytes) {
      cutIndex = i;
      break;
    }
    keptLines.push(line);
    usedBytes += addedBytes;
  }

  const sections = splitDiffIntoSections(normalized);
  const truncatedFiles: string[] = [];
  let cursor = 0;

  for (const section of sections) {
    const sectionLineCount = section.text.split("\n").length;
    const sectionEnd = cursor + sectionLineCount;
    if (sectionEnd > cutIndex && section.file && !truncatedFiles.includes(section.file)) {
      truncatedFiles.push(section.file);
    }
    cursor = sectionEnd;
  }

  if (truncatedFiles.length === 0) {
    truncatedFiles.push(...fallbackFiles);
  }

  return {
    diffText: keptLines.join("\n"),
    totalBytes,
    truncated: true,
    truncatedFiles,
  };
}

export async function collectUnifiedDiff(
  worktreePath: string,
  baseRef: string,
  diffMaxBytes: number,
  env?: NodeJS.ProcessEnv,
): Promise<DiffSnapshot> {
  const mergeBase = await resolveMergeBase(worktreePath, baseRef, env);

  const nameStatusResult = await runGit(["diff", "--name-status", mergeBase], {
    cwd: worktreePath,
    env,
  });
  const trackedEntries = nameStatusResult.exitCode === 0
    ? nameStatusResult.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : [];

  const untrackedResult = await runGit(
    ["ls-files", "--others", "--exclude-standard"],
    { cwd: worktreePath, env },
  );
  const untrackedFiles = untrackedResult.exitCode === 0
    ? untrackedResult.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .sort()
    : [];

  const changedFiles = [
    ...trackedEntries.map((entry) => {
      const parts = entry.split("\t");
      const status = parts[0] ?? "M";
      if (parts.length >= 3) {
        return `${status} ${parts[1]} -> ${parts[2]}`;
      }
      return `${status} ${parts[1] ?? entry}`;
    }),
    ...untrackedFiles.map((file) => `A ${file}`),
  ].sort();

  const fileNamesOnly = [
    ...trackedEntries.map((entry) => {
      const parts = entry.split("\t");
      return parts[parts.length - 1] ?? entry;
    }),
    ...untrackedFiles,
  ];

  const trackedDiffResult = await runGit(["diff", "--no-ext-diff", mergeBase], {
    cwd: worktreePath,
    env,
  });
  const diffParts: string[] = [];
  if (trackedDiffResult.exitCode === 0 && trackedDiffResult.stdout.trim().length > 0) {
    diffParts.push(trackedDiffResult.stdout.trimEnd());
  }

  for (const relPath of untrackedFiles) {
    const untrackedDiff = await runGit(
      ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", relPath],
      { cwd: worktreePath, env },
    );
    // git diff --no-index returns exit code 1 when files differ.
    if (
      (untrackedDiff.exitCode === 0 || untrackedDiff.exitCode === 1) &&
      untrackedDiff.stdout.trim().length > 0
    ) {
      diffParts.push(untrackedDiff.stdout.trimEnd());
    }
  }

  const fullDiff = diffParts.join("\n");
  const truncatedResult = truncateDiffByBytes(fullDiff, diffMaxBytes, fileNamesOnly);

  return {
    baseRef,
    mergeBase,
    changedFiles,
    diffText: truncatedResult.diffText,
    totalBytes: truncatedResult.totalBytes,
    maxBytes: diffMaxBytes,
    truncated: truncatedResult.truncated,
    truncatedFiles: truncatedResult.truncatedFiles,
  };
}

export function buildLayer2Context(input: {
  intentDoc?: string;
  issue: Pick<IssueInfo, "number" | "title" | "body">;
  diff?: DiffSnapshot;
}): string {
  const sections: string[] = ["## 共有文脈（Layer 2）"];

  if (input.intentDoc && input.intentDoc.trim().length > 0) {
    sections.push(`### docs/intent.md\n\n${input.intentDoc.trim()}`);
  }

  sections.push(
    `### Issue #${input.issue.number}: ${input.issue.title}\n\n${input.issue.body.trim()}`,
  );

  if (input.diff) {
    const fileLines =
      input.diff.changedFiles.length > 0
        ? input.diff.changedFiles.map((file) => `- ${file}`).join("\n")
        : "- なし";
    sections.push(`### 変更ファイル一覧（base: ${input.diff.baseRef}）\n\n${fileLines}`);

    const diffLines: string[] = ["### 共有差分（unified diff）"];
    if (input.diff.truncated) {
      diffLines.push(
        `> 注意: diff が上限 ${input.diff.maxBytes} バイトを超過したため、全 ${input.diff.totalBytes} バイトのうち一部を切り詰めています。未確認・一部省略ファイル: ${input.diff.truncatedFiles.join(", ")}`,
      );
    }
    if (input.diff.diffText.length > 0) {
      diffLines.push(`\`\`\`diff\n${input.diff.diffText}\n\`\`\``);
    } else {
      diffLines.push("（差分なし）");
    }
    sections.push(diffLines.join("\n\n"));
  }

  return sections.join("\n\n");
}

export function assembleThreeLayerPrompt(
  layer1: string,
  layer2: string,
  layer3: string,
): string {
  return `${layer1.trim()}\n\n---\n\n${layer2.trim()}\n\n---\n\n${layer3.trim()}\n`;
}

export async function writeSharedContextSnapshot(
  root: string,
  issue: number,
  worktreePath: string,
  baseRef: string,
  issueInfo: Pick<IssueInfo, "number" | "title" | "body">,
  env?: NodeJS.ProcessEnv,
): Promise<SharedContextSnapshot> {
  const mergedEnv = await loadMdwEnv(root, env);
  const diffMaxBytes = getDiffMaxBytes(mergedEnv);
  const intentDoc = await readIntentDoc(worktreePath, root);
  const diff = await collectUnifiedDiff(worktreePath, baseRef, diffMaxBytes, env);

  const content = `${buildLayer2Context({ intentDoc, issue: issueInfo, diff })}\n`;
  const meta: SharedContextMeta = {
    baseRef: diff.baseRef,
    mergeBase: diff.mergeBase,
    changedFiles: diff.changedFiles,
    totalBytes: diff.totalBytes,
    maxBytes: diff.maxBytes,
    truncated: diff.truncated,
    truncatedFiles: diff.truncatedFiles,
  };

  const snapshotPath = await writeRunText(root, issue, "shared-context.md", content);
  await writeRunJson(root, issue, "shared-context.meta.json", meta);

  return {
    content,
    meta,
    path: snapshotPath,
  };
}

export async function loadSharedContextSnapshot(
  root: string,
  issue: number,
): Promise<SharedContextSnapshot | undefined> {
  const { getIssueRunDir } = await import("./root.mts");
  const { readRunJson, readRunText } = await import("./run-store.mts");
  const content = await readRunText(root, issue, "shared-context.md");
  if (content === undefined) {
    return undefined;
  }
  const meta = (await readRunJson<SharedContextMeta>(
    root,
    issue,
    "shared-context.meta.json",
  )) ?? {
    baseRef: "main",
    mergeBase: "",
    changedFiles: [],
    totalBytes: Buffer.byteLength(content, "utf8"),
    maxBytes: 65536,
    truncated: false,
    truncatedFiles: [],
  };
  return {
    content,
    meta,
    path: path.join(getIssueRunDir(root, issue), "shared-context.md"),
  };
}

export async function ensureSharedContextSnapshot(
  root: string,
  issue: number,
  worktreePath: string,
  baseRef: string,
  issueInfo: Pick<IssueInfo, "number" | "title" | "body">,
  env?: NodeJS.ProcessEnv,
): Promise<SharedContextSnapshot> {
  const existing = await loadSharedContextSnapshot(root, issue);
  if (existing) {
    return existing;
  }
  return writeSharedContextSnapshot(root, issue, worktreePath, baseRef, issueInfo, env);
}

