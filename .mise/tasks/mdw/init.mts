#!/usr/bin/env node
//MISE description="MDW の初期設定ファイル配置と環境診断を行う"

import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildAgentInvocation } from "./_lib/agent-client.mts";
import { isMainModule, logInfo, runCli, type TaskResult } from "./_lib/cli.mts";
import { loadMdwEnv, resolveAgentConfig } from "./_lib/config.mts";
import { commandExists } from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";

const TASK_NAME = "mdw:init";

export interface InitOptions {
  cwd?: string;
  dryRun?: boolean;
  force?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface InitDiagnostics {
  node: string;
  git: boolean;
  gh: boolean;
  mise: boolean;
  defaultProvider: string;
  defaultCommand: string;
  defaultCommandFound: boolean;
}

export interface InitData {
  root: string;
  dryRun: boolean;
  created: string[];
  overwritten: string[];
  skipped: string[];
  diagnostics: InitDiagnostics;
}

const CONF_MDW_TOML = `# MDW (mise dev workflows) 既定設定
# 役割別のプロバイダ・モデル設定は .mdw/models.env（個人上書きは .mdw/models.local.env）で行います。
`;

const MDW_GITIGNORE = `models.local.env
runs/
`;

const MODELS_ENV_TEMPLATE = `# .mdw/models.env（秘密情報は書かない）
MDW_DEFAULT_PROVIDER=claude
# MDW_DEFAULT_MODEL=            # 未指定なら CLI 側の既定モデルに委譲
# MDW_DEFAULT_EFFORT=
MDW_DEFAULT_BILLING=subscription

# 役割別の上書き（必要な項目のみ指定）
# MDW_IMPLEMENT_PROVIDER=claude
# MDW_IMPLEMENT_MODEL=
# MDW_IMPLEMENT_EFFORT=
# MDW_DOCS_PROVIDER=claude
# MDW_EVIDENCE_PROVIDER=claude
# MDW_REVIEW_PROVIDER=codex
# MDW_REVIEW_SECURITY_MODEL=
# MDW_ADVERSARIAL_PROVIDER=claude

# コマンド差し替え・追加引数（通常は .mdw/models.local.env に設定）
# MDW_CLAUDE_CMD="fnox proxy run --sandbox -- claude -p"
# MDW_AGY_CMD="fnox proxy run --sandbox -- agy --input-format stream-json --output-format stream-json"
# MDW_IMPLEMENT_CMD=
# MDW_CLAUDE_ARGS=
# MDW_AGY_ARGS=

# 実行時制御
MDW_MAX_REWRITES=3
MDW_DIFF_MAX_BYTES=65536
`;

const MANAGED_FILES: ReadonlyArray<{ relativePath: string; content: string }> = [
  { relativePath: path.join(".mise", "conf.d", "mdw.toml"), content: CONF_MDW_TOML },
  { relativePath: path.join(".mdw", ".gitignore"), content: MDW_GITIGNORE },
  { relativePath: path.join(".mdw", "models.env"), content: MODELS_ENV_TEMPLATE },
];

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveInitRoot(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    return await resolveMdwRoot(cwd, env);
  } catch {
    return path.resolve(cwd);
  }
}

export async function run(options: InitOptions = {}): Promise<TaskResult<InitData>> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const root = await resolveInitRoot(cwd, env);

  const created: string[] = [];
  const overwritten: string[] = [];
  const skipped: string[] = [];

  for (const file of MANAGED_FILES) {
    const absPath = path.join(root, file.relativePath);
    const exists = await fileExists(absPath);

    if (exists && !force) {
      skipped.push(file.relativePath);
      logInfo(TASK_NAME, `既存のためスキップ: ${file.relativePath}`);
      continue;
    }

    if (exists) {
      overwritten.push(file.relativePath);
      logInfo(TASK_NAME, `${dryRun ? "[dry-run] " : ""}上書き: ${file.relativePath}`);
    } else {
      created.push(file.relativePath);
      logInfo(TASK_NAME, `${dryRun ? "[dry-run] " : ""}作成: ${file.relativePath}`);
    }

    if (!dryRun) {
      await mkdir(path.dirname(absPath), { recursive: true });
      await writeFile(absPath, file.content, "utf8");
    }
  }

  const mergedEnv = await loadMdwEnv(root, env);
  let defaultProvider = "claude";
  let defaultCommand = "claude";
  let defaultCommandFound = false;
  try {
    const config = resolveAgentConfig(mergedEnv, "implement");
    defaultProvider = config.provider;
    const invocation = buildAgentInvocation(config, env);
    defaultCommand = invocation.command;
    defaultCommandFound = await commandExists(invocation.command, invocation.env);
  } catch {
    defaultCommandFound = false;
  }

  const diagnostics: InitDiagnostics = {
    node: process.versions.node,
    git: await commandExists("git", env),
    gh: await commandExists("gh", env),
    mise: await commandExists("mise", env),
    defaultProvider,
    defaultCommand,
    defaultCommandFound,
  };

  logInfo(
    TASK_NAME,
    `診断: node=${diagnostics.node} git=${diagnostics.git} gh=${diagnostics.gh} mise=${diagnostics.mise} ${defaultProvider}(${defaultCommand})=${defaultCommandFound}`,
  );

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      root,
      dryRun,
      created,
      overwritten,
      skipped,
      diagnostics,
    },
  };
}

if (isMainModule(import.meta)) {
  await runCli(TASK_NAME, async () => {
    const { values } = parseArgs({
      options: {
        "dry-run": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
      },
      strict: true,
    });
    return run({
      dryRun: values["dry-run"],
      force: values.force,
    });
  });
}
