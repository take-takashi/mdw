#!/usr/bin/env node
//MISE description="壁打ちプロンプトの出力または対話 AI CLI の起動を行う"

import { spawn } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildAgentInvocation } from "./_lib/agent-client.mts";
import {
  exitCodeForStatus,
  isMainModule,
  logError,
  logInfo,
  printTaskResult,
  type TaskResult,
} from "./_lib/cli.mts";
import {
  loadMdwEnv,
  resolveAgentConfig,
  type ProviderName,
} from "./_lib/config.mts";
import { loadPromptFile, readIntentDoc } from "./_lib/context.mts";
import { commandExists } from "./_lib/git.mts";
import { resolveMdwRoot } from "./_lib/root.mts";

const TASK_NAME = "mdw:interview";
const VALID_PROVIDERS: readonly ProviderName[] = ["claude", "codex", "agy"];

export interface InterviewOptions {
  promptOnly?: boolean;
  topic?: string;
  provider?: ProviderName;
  interactiveStdio?: "inherit" | "pipe";
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InterviewData {
  mode: "prompt" | "interactive";
  prompt: string;
  provider?: ProviderName;
  command?: string;
  args?: string[];
  stdout?: string;
}

async function resolveRootFallback(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    return await resolveMdwRoot(cwd, env);
  } catch {
    return path.resolve(cwd);
  }
}

export async function run(options: InterviewOptions = {}): Promise<TaskResult<InterviewData>> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const root = await resolveRootFallback(cwd, env);

  const guide = (await loadPromptFile(root, "interview.md")).trim();
  const intentDoc = await readIntentDoc(undefined, root);
  const sections: string[] = [guide];
  if (intentDoc && intentDoc.trim().length > 0) {
    sections.push(`## 参考: docs/intent.md\n\n${intentDoc.trim()}`);
  }
  if (options.topic && options.topic.trim().length > 0) {
    sections.push(`## 今回のテーマ\n\n${options.topic.trim()}`);
  }
  const prompt = `${sections.join("\n\n---\n\n")}\n`;

  if (options.promptOnly) {
    return {
      task: TASK_NAME,
      status: "done",
      data: {
        mode: "prompt",
        prompt,
      },
    };
  }

  const mergedEnv = await loadMdwEnv(root, env);
  const baseConfig = resolveAgentConfig(mergedEnv, "implement");
  const provider: ProviderName = options.provider ?? baseConfig.provider;
  const interviewCmd = mergedEnv.MDW_INTERVIEW_CMD?.trim();

  // Interactive mode intentionally defaults to bare provider binary (not non-interactive -p / exec).
  const invocation = buildAgentInvocation(
    {
      role: "implement",
      provider,
      billing: baseConfig.billing,
      ...(baseConfig.model ? { model: baseConfig.model } : {}),
      cmd: interviewCmd && interviewCmd.length > 0 ? interviewCmd : provider,
    },
    env,
  );

  const available = await commandExists(invocation.command, invocation.env);
  if (!available) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `対話 CLI が見つかりません (${invocation.command})。プロンプトのみ出力する場合は --prompt を使用してください。`,
      data: {
        mode: "interactive",
        prompt,
        provider,
        command: invocation.command,
        args: invocation.args,
      },
    };
  }

  const stdioMode = options.interactiveStdio ?? "inherit";
  logInfo(TASK_NAME, `対話 CLI を起動: ${invocation.command} ${invocation.args.join(" ")}`.trim());

  const execResult = await new Promise<{ exitCode: number; stdout: string }>((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      env: invocation.env,
      shell: false,
      stdio: stdioMode === "pipe" ? ["pipe", "pipe", "pipe"] : "inherit",
    });

    const stdoutChunks: Buffer[] = [];
    if (stdioMode === "pipe") {
      child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stdin?.on("error", () => {});
      child.stdin?.end(prompt, "utf8");
    }

    child.on("error", (error) => {
      reject(new Error(`対話 CLI 起動に失敗しました (${invocation.command}): ${error.message}`));
    });
    child.on("close", (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      });
    });
  });

  if (execResult.exitCode !== 0) {
    return {
      task: TASK_NAME,
      status: "wait",
      reason: `対話 CLI が異常終了しました (exitCode=${execResult.exitCode})`,
      data: {
        mode: "interactive",
        prompt,
        provider,
        command: invocation.command,
        args: invocation.args,
        ...(stdioMode === "pipe" ? { stdout: execResult.stdout } : {}),
      },
    };
  }

  return {
    task: TASK_NAME,
    status: "done",
    data: {
      mode: "interactive",
      prompt,
      provider,
      command: invocation.command,
      args: invocation.args,
      ...(stdioMode === "pipe" ? { stdout: execResult.stdout } : {}),
    },
  };
}

if (isMainModule(import.meta)) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        prompt: { type: "boolean", default: false },
        topic: { type: "string" },
        provider: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
    let provider: ProviderName | undefined;
    if (values.provider !== undefined) {
      if (!(VALID_PROVIDERS as readonly string[]).includes(values.provider)) {
        throw new Error(
          `不正な --provider です: ${values.provider}（許可値: ${VALID_PROVIDERS.join(", ")}）`,
        );
      }
      provider = values.provider as ProviderName;
    }
    const topic = values.topic ?? (positionals.length > 0 ? positionals.join(" ") : undefined);
    const result = await run({
      promptOnly: values.prompt,
      topic,
      provider,
    });
    if (values.json || result.data?.mode !== "prompt") {
      printTaskResult(result);
    } else {
      process.stdout.write(result.data.prompt);
    }
    process.exitCode = exitCodeForStatus(result.status);
  } catch (error) {
    logError(TASK_NAME, error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
