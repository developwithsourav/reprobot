import { ChildProcess, spawn } from "child_process";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import path from "path";
import { issueContext, normalizeVerdict, type AgentOptions } from "@/lib/agent";
import { killProcessTree } from "@/lib/sandbox";
import type { ReproEvent, Verdict } from "@/lib/types";

const CODEX_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_CAPTURED_OUTPUT = 10 * 1024;
const ALLOWED_REPRO_FILENAME = /^repro\.(py|js|ts|mjs)$/;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function valueString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function cappedAppend(current: string, chunk: Buffer | string): string {
  if (current.length >= MAX_CAPTURED_OUTPUT) return current;
  const next = current + chunk.toString();
  return next.length > MAX_CAPTURED_OUTPUT ? `${next.slice(0, MAX_CAPTURED_OUTPUT)}\n[output truncated]` : next;
}

function textFrom(value: JsonRecord): string | null {
  const direct = valueString(value.text) ?? valueString(value.message) ?? valueString(value.content);
  if (direct) return direct;

  if (Array.isArray(value.content)) {
    const parts = value.content.flatMap((part) => {
      if (typeof part === "string") return [part];
      if (!isRecord(part)) return [];
      return [valueString(part.text) ?? valueString(part.content) ?? valueString(part.message)].filter(
        (text): text is string => Boolean(text)
      );
    });
    return parts.length ? parts.join("\n") : null;
  }

  return null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function lastJsonFence(message: string): unknown | null {
  const matches = [...message.matchAll(/```json\s*([\s\S]*?)\s*```/gi)];
  if (!matches.length) return null;
  try {
    return JSON.parse(matches[matches.length - 1][1]);
  } catch {
    return null;
  }
}

function normalizeCodexVerdict(input: unknown, workspace: string): Verdict {
  if (!isRecord(input)) return normalizeVerdict(input, workspace);

  const reproFile = input.reproFile;
  if (typeof reproFile !== "string") return normalizeVerdict(input, workspace);

  const basename = path.basename(reproFile);
  return normalizeVerdict(
    { ...input, reproFile: ALLOWED_REPRO_FILENAME.test(basename) ? basename : null },
    workspace
  );
}

function humanReadableCommand(command: string): string {
  const trimmed = command.trim();
  const shellWrapper = trimmed.match(
    /^(?:"[^"]*(?:powershell|pwsh|cmd|bash|sh)(?:\.exe)?"|\S*(?:powershell|pwsh|cmd|bash|sh)(?:\.exe)?)\s+(?:(?:-[A-Za-z]+|\/[A-Za-z]+)\s+)*(?:-Command|-c|\/c)\s+([\s\S]+)$/i
  );
  if (!shellWrapper) return trimmed;

  const inner = shellWrapper[1].trim();
  return (inner.startsWith("\"") && inner.endsWith("\"")) || (inner.startsWith("'") && inner.endsWith("'"))
    ? inner.slice(1, -1)
    : inner;
}

function fallbackVerdict(exitCode: number | null, stderr: string, timedOut: boolean): Verdict {
  const details = [
    `Codex agent finished without a parseable structured verdict (exit code ${exitCode ?? "unknown"}).`,
    timedOut ? "The ten-minute Codex execution limit was reached." : "",
    stderr.trim() ? `CLI stderr:\n${stderr.trim()}` : ""
  ].filter(Boolean).join("\n\n");
  return {
    status: "not_reproduced",
    reproFile: null,
    runCommand: null,
    observedOutput: details,
    explanation: "The Codex backend did not end with the required JSON verdict, so ReproBot cannot claim a verified reproduction.",
    suggestedFix: null,
    reproContent: null
  };
}

function codexPrompt(issue: AgentOptions["issue"]): string {
  return `${issueContext(issue)}

You are the ReproBot Codex backend. Investigate this repository, which is already cloned in the current directory.

- Write the SMALLEST reproduction script named exactly repro.py, repro.js, repro.mjs, or repro.ts in the repository root.
- EXECUTE the reproduction before deciding the verdict. Verify that the observed failure matches the report; a wrong value with exit code 0 counts when it matches the report.
- Prefer zero or minimal installs and import from the checked-out source whenever possible.
- Do not modify source files. Only create or change the repro script.
- In the final JSON, reproFile must be ONLY the bare filename (for example repro.py), never an absolute or relative path.
- If the issue cannot be verified, be honest and return not_reproduced or needs_info.
- When reproduced, suggestedFix should be a concise unified-diff-style proposal anchored to real files you inspected; otherwise use null.

Your final message must END with a fenced code block tagged json containing EXACTLY this object shape:
\`\`\`json
{"status":"reproduced"|"not_reproduced"|"needs_info","reproFile":string|null,"runCommand":string|null,"observedOutput":string,"explanation":string,"suggestedFix":string|null}
\`\`\`
Do not put anything after that code block.`;
}

function queueEvent(
  previous: Promise<void>,
  onEvent: AgentOptions["onEvent"],
  event: ReproEvent
): Promise<void> {
  return previous.then(() => Promise.resolve(onEvent(event))).catch(() => undefined);
}

interface ParsedCodexLine {
  events: ReproEvent[];
  agentMessage?: string;
}

/** Maps Codex CLI's evolving JSONL event schema to ReproBot's stable SSE events. */
function parseCodexLine(line: string): ParsedCodexLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { events: [{ type: "step", text: `Codex output: ${line.slice(0, 500)}` }] };
  }
  if (!isRecord(parsed)) return { events: [] };

  const item = isRecord(parsed.item) ? parsed.item : parsed;
  const outerType = valueString(parsed.type) ?? "event";
  const itemType = valueString(item.type) ?? outerType;
  const normalizedType = itemType.toLowerCase();
  const events: ReproEvent[] = [];

  const isAgentMessage = normalizedType.includes("agent_message") || normalizedType === "message";
  const isReasoning = normalizedType.includes("reasoning") || normalizedType.includes("analysis");
  if (isAgentMessage || isReasoning) {
    const text = textFrom(item);
    if (text) {
      events.push({ type: "step", text });
      return isAgentMessage ? { events, agentMessage: text } : { events };
    }
  }

  const command = valueString(item.command) ?? valueString(parsed.command);
  const output = valueString(item.aggregated_output) ?? valueString(item.output) ?? valueString(item.stdout) ?? valueString(parsed.output) ?? valueString(parsed.stdout);
  const stderr = valueString(item.stderr) ?? valueString(parsed.stderr) ?? "";
  const exitCode = numberOrNull(item.exit_code) ?? numberOrNull(item.exitCode) ?? numberOrNull(parsed.exit_code) ?? numberOrNull(parsed.exitCode);
  const commandEvent = normalizedType.includes("command") || Boolean(command);
  if (commandEvent && command) {
    events.push({ type: "tool", name: "codex_command", args: { command: humanReadableCommand(command) } });
    if (output !== null || stderr || exitCode !== null) {
      events.push({ type: "output", stdout: output ?? "", stderr, exitCode });
    }
    return { events };
  }

  const errorText = valueString(parsed.error) ?? valueString(item.error);
  if (errorText) {
    events.push({ type: "step", text: `Codex error: ${errorText}` });
    return { events };
  }

  if (outerType === "thread.started" || outerType === "turn.started") {
    events.push({ type: "step", text: outerType === "thread.started" ? "Codex CLI session started." : "Codex is investigating the issue." });
    return { events };
  }
  if (outerType === "turn.completed") {
    events.push({ type: "step", text: "Codex completed its investigation turn." });
    return { events };
  }

  // Preserve useful visibility without assuming a particular Codex CLI version.
  if (outerType !== "event") events.push({ type: "step", text: `Codex event: ${outerType}` });
  return { events };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Analysis cancelled", "AbortError");
}

/** Checks that the CLI is installed and executable; it deliberately does not require a logged-in account. */
export function isCodexCliAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn("codex", ["--version"], {
      shell: process.platform === "win32",
      windowsHide: true,
      stdio: "ignore"
    });
    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(available);
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(false);
    }, 10_000);
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
}

/** Runs a logged-in Codex CLI session against an already-cloned repository. */
export async function runCodexAgent({ workspace, issue, signal, onEvent }: AgentOptions): Promise<Verdict> {
  throwIfAborted(signal);
  await onEvent({ type: "step", text: "Starting Codex agent (GPT-5.6) in the cloned workspace." });

  return new Promise<Verdict>((resolve, reject) => {
    let stdoutBuffer = "";
    let stderr = "";
    let eventChain = Promise.resolve();
    let lastAgentMessage = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(
      "codex",
      ["exec", "--json", "--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "--skip-git-repo-check", "-"],
      {
        cwd: workspace,
        shell: process.platform === "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CI: "1" }
      }
    );

    const emit = (event: ReproEvent) => {
      eventChain = queueEvent(eventChain, onEvent, event);
    };
    const consumeLine = (line: string) => {
      if (!line.trim()) return;
      const mapped = parseCodexLine(line);
      if (mapped.agentMessage) lastAgentMessage = mapped.agentMessage;
      for (const event of mapped.events) emit(event);
    };
    const flushLines = () => {
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) consumeLine(line);
    };

    const abortHandler = () => {
      aborted = true;
      killProcessTree(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, CODEX_TIMEOUT_MS);

    const settle = async (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortHandler);
      if (stdoutBuffer.trim()) consumeLine(stdoutBuffer);
      await eventChain;

      if (aborted || signal?.aborted) {
        reject(new DOMException("Analysis cancelled", "AbortError"));
        return;
      }

      await onEvent({ type: "step", text: `Codex agent finished, exit code ${exitCode ?? "unknown"}.` });
      const rawVerdict = lastJsonFence(lastAgentMessage);
      let verdict: Verdict;
      try {
        if (rawVerdict === null) throw new Error("No JSON verdict fence found.");
        verdict = normalizeCodexVerdict(rawVerdict, workspace);
        if (verdict.reproFile && existsSync(path.join(workspace, verdict.reproFile))) {
          verdict.reproContent = await readFile(path.join(workspace, verdict.reproFile), "utf8");
        }
      } catch {
        verdict = fallbackVerdict(exitCode, stderr, timedOut);
      }
      await onEvent({ type: "verdict", verdict });
      resolve(verdict);
    };

    if (signal?.aborted) abortHandler();
    signal?.addEventListener("abort", abortHandler, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString();
      flushLines();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = cappedAppend(stderr, chunk);
    });
    child.on("error", () => settle(null));
    child.on("close", (code: number | null) => settle(code));

    child.stdin?.on("error", () => undefined);
    child.stdin?.end(codexPrompt(issue));
  });
}
