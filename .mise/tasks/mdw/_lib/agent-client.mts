import {
  loadMdwEnv,
  resolveAgentConfig,
  type AgentRole,
  type AgentSubRole,
  type ProviderName,
  type ResolvedAgentConfig,
} from "./config.mts";
import { execCommand } from "./git.mts";
import { resolveMdwRoot } from "./root.mts";

export const SUBSCRIPTION_BLOCKED_API_KEYS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
] as const;

export const DEFAULT_PROVIDER_COMMANDS: Record<ProviderName, readonly string[]> = {
  claude: ["claude", "-p"],
  codex: ["codex", "exec"],
  agy: ["agy", "--input-format", "stream-json", "--output-format", "stream-json"],
};

export const PROVIDER_API_KEYS: Record<ProviderName, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY"],
  codex: ["OPENAI_API_KEY"],
  agy: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
};

export interface AgentInvocation {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface InvokeAgentInput {
  role: AgentRole;
  subRole?: AgentSubRole;
  prompt: string;
  cwd: string;
  root?: string;
  env?: NodeJS.ProcessEnv;
  timeoutSeconds?: number;
}

export interface InvokeAgentOutput {
  stdout: string;
  stderr: string;
  config: ResolvedAgentConfig;
  command: string;
  args: string[];
}

export function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === "\\" && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= input.length) {
        throw new Error(`コマンド文字列の末尾に不正なバックスラッシュがあります: ${input}`);
      }
      current += input[i + 1];
      i += 1;
      inToken = true;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote) {
    throw new Error(`コマンド文字列に閉じられていないクォートがあります: ${input}`);
  }

  if (inToken) {
    tokens.push(current);
  }

  if (tokens.length === 0) {
    throw new Error("コマンド文字列が空です。");
  }

  return tokens;
}

export function buildAgentInvocation(
  config: ResolvedAgentConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): AgentInvocation {
  const baseTokens = config.cmd
    ? tokenizeCommand(config.cmd)
    : [...DEFAULT_PROVIDER_COMMANDS[config.provider]];

  const extraArgs: string[] = [];
  if (config.model) {
    extraArgs.push("--model", config.model);
  }
  if (config.effort) {
    extraArgs.push("--effort", config.effort);
  }
  if (config.args) {
    extraArgs.push(...tokenizeCommand(config.args));
  }

  const allTokens = [...baseTokens, ...extraArgs];
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };

  if (config.billing === "subscription") {
    for (const key of SUBSCRIPTION_BLOCKED_API_KEYS) {
      delete childEnv[key];
    }
  } else {
    const allowedKeys = PROVIDER_API_KEYS[config.provider];
    const hasKey = allowedKeys.some((key) => {
      const value = childEnv[key];
      return typeof value === "string" && value.trim().length > 0;
    });
    if (!hasKey) {
      throw new Error(
        `BILLING=api (${config.provider}) ですが、必要な API キー環境変数が未設定です (${allowedKeys.join(" または ")})。`,
      );
    }
  }

  return {
    command: allTokens[0],
    args: allTokens.slice(1),
    env: childEnv,
  };
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars)}\n... (truncated)`;
}

function hasFormatFlag(
  args: readonly string[],
  flag: string,
  expectedValue: string,
): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === `${flag}=${expectedValue}`) {
      return true;
    }
    if (arg === flag && args[i + 1] === expectedValue) {
      return true;
    }
  }
  return false;
}

export function usesAgyStreamJson(args: readonly string[]): boolean {
  return (
    hasFormatFlag(args, "--input-format", "stream-json") &&
    hasFormatFlag(args, "--output-format", "stream-json")
  );
}

export function formatAgyStreamInput(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
}

function findLastAgyResultEvent(
  rawStdout: string,
): { status?: unknown; response?: unknown; error?: unknown } | undefined {
  let lastResult: { status?: unknown; response?: unknown; error?: unknown } | undefined;
  const lines = rawStdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as {
        event?: unknown;
        result?: unknown;
      };
      if (
        parsed.event === "result" &&
        typeof parsed.result === "object" &&
        parsed.result !== null
      ) {
        lastResult = parsed.result as {
          status?: unknown;
          response?: unknown;
          error?: unknown;
        };
      }
    } catch {
      // Ignore non-JSON diagnostic lines emitted on stdout.
    }
  }
  return lastResult;
}

export function parseAgyStreamOutput(rawStdout: string): string {
  const resultEvent = findLastAgyResultEvent(rawStdout);
  if (!resultEvent) {
    throw new Error(
      `agy stream-json 出力から result イベントを取得できませんでした: ${truncateText(rawStdout, 400)}`,
    );
  }
  const status = typeof resultEvent.status === "string" ? resultEvent.status.toUpperCase() : "";
  const errorText = typeof resultEvent.error === "string" ? resultEvent.error.trim() : "";
  if (status === "ERROR" || errorText.length > 0) {
    throw new Error(`agy stream-json がエラーを返しました: ${errorText || status}`);
  }
  if (typeof resultEvent.response !== "string") {
    throw new Error("agy stream-json result イベントの response が文字列ではありません。");
  }
  return resultEvent.response;
}

export async function invokeAgent(input: InvokeAgentInput): Promise<InvokeAgentOutput> {
  const baseEnv = input.env ?? process.env;
  const root = input.root ?? (await resolveMdwRoot(input.cwd, baseEnv));
  const mergedEnv = await loadMdwEnv(root, baseEnv);
  const config = resolveAgentConfig(mergedEnv, input.role, input.subRole);
  const invocation = buildAgentInvocation(config, baseEnv);
  const streamJson = config.provider === "agy" && usesAgyStreamJson(invocation.args);

  const result = await execCommand(invocation.command, invocation.args, {
    cwd: input.cwd,
    env: invocation.env,
    input: streamJson ? formatAgyStreamInput(input.prompt) : input.prompt,
    timeoutMs: input.timeoutSeconds ? input.timeoutSeconds * 1000 : undefined,
  });

  if (result.timedOut) {
    throw new Error(
      `AI CLI がタイムアウトしました (role=${input.role}, provider=${config.provider}, cmd=${invocation.command})`,
    );
  }
  if (result.exitCode !== 0) {
    let fallbackDetail = result.stdout;
    if (streamJson) {
      const event = findLastAgyResultEvent(result.stdout);
      if (event && typeof event.error === "string" && event.error.trim().length > 0) {
        fallbackDetail = event.error.trim();
      }
    }
    const detail = truncateText(result.stderr || fallbackDetail, 1000);
    throw new Error(
      `AI CLI がエラー終了しました (role=${input.role}, provider=${config.provider}, exitCode=${result.exitCode}): ${detail}`,
    );
  }

  const stdout = streamJson ? parseAgyStreamOutput(result.stdout) : result.stdout;

  return {
    stdout,
    stderr: result.stderr,
    config,
    command: invocation.command,
    args: invocation.args,
  };
}

function tryParseJsonObject<T>(candidate: string): { ok: true; value: T } | { ok: false } {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { ok: true, value: parsed as T };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

export function parseAgentJson<T = Record<string, unknown>>(raw: string): T {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("AI 出力が空のため JSON を解析できませんでした。");
  }

  const direct = tryParseJsonObject<T>(trimmed);
  if (direct.ok) {
    return direct.value;
  }

  const fenceRegex = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    const parsed = tryParseJsonObject<T>(fenceMatch[1].trim());
    if (parsed.ok) {
      return parsed.value;
    }
  }

  // Fallback: balanced brace scan respecting JSON strings and escapes.
  for (let start = 0; start < trimmed.length; start += 1) {
    if (trimmed[start] !== "{") {
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let end = start; end < trimmed.length; end += 1) {
      const ch = trimmed[end];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParseJsonObject<T>(trimmed.slice(start, end + 1));
          if (parsed.ok) {
            return parsed.value;
          }
          break;
        }
      }
    }
  }

  throw new Error(`AI 出力から有効な JSON オブジェクトを解析できませんでした: ${truncateText(trimmed, 400)}`);
}

