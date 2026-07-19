import OpenAI from "openai";
import { existsSync } from "fs";
import { mkdir, readdir, readFile, stat, writeFile } from "fs/promises";
import path from "path";
import { runCommand } from "@/lib/sandbox";
import type { CommandResult } from "@/lib/sandbox";
import type { GitHubIssue, ReproEvent, Verdict, VerdictStatus } from "@/lib/types";

const MAX_ROUNDS = 6;
const ALLOWED_REPRO = /^repro\.(py|js|ts|mjs)$/;

const TOOLS = [
  {
    type: "function" as const,
    name: "list_dir",
    strict: false,
    description: "List entries in a path relative to the cloned repository. Use this to orient yourself before reading files.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Relative directory path. Use . for repository root." } },
      required: ["path"],
      additionalProperties: false
    }
  },
  {
    type: "function" as const,
    name: "read_file",
    strict: false,
    description: "Read a text file relative to the cloned repository. At most 300 lines are returned.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 }
      },
      required: ["path"],
      additionalProperties: false
    }
  },
  {
    type: "function" as const,
    name: "setup_workspace",
    strict: false,
    description: "Install only what the reproduction needs. Commands are allowlisted to pip/npm install and Python venv setup, and have a 180 second limit.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false
    }
  },
  {
    type: "function" as const,
    name: "write_repro",
    strict: false,
    description: "Write the final minimal reproduction to exactly repro.py, repro.js, repro.ts, or repro.mjs in the repository root.",
    parameters: {
      type: "object",
      properties: { filename: { type: "string" }, content: { type: "string" } },
      required: ["filename", "content"],
      additionalProperties: false
    }
  },
  {
    type: "function" as const,
    name: "run_repro",
    strict: false,
    description: "Execute the reproduction. Only python repro.py, node repro.*, and npx tsx repro.ts are permitted; command time limit is 60 seconds.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false
    }
  },
  {
    type: "function" as const,
    name: "finish",
    strict: false,
    description: "Return the final structured verdict. Only call after executing the repro, unless missing information makes execution impossible.",
    parameters: {
      type: "object",
      properties: {
        verdict: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["reproduced", "not_reproduced", "needs_info"] },
            reproFile: { type: ["string", "null"] },
            runCommand: { type: ["string", "null"] },
            observedOutput: { type: "string" },
            explanation: { type: "string" },
            suggestedFix: { type: ["string", "null"] }
          },
          required: ["status", "reproFile", "runCommand", "observedOutput", "explanation", "suggestedFix"],
          additionalProperties: false
        }
      },
      required: ["verdict"],
      additionalProperties: false
    }
  }
];

const SYSTEM_PROMPT = `You are ReproBot, an expert bug-reproduction engineer.
Your job is to investigate one GitHub issue inside a shallow clone and return a verified verdict.

Work methodically:
- Explore only with the supplied tools. Read the issue closely and inspect the smallest relevant surface area.
- Write the SMALLEST standalone repro that fails in the way the issue describes. Prefer zero or minimal installs: import or require the cloned source directly whenever possible.
- Always execute the script with run_repro before claiming reproduction. After each run compare the observed behavior with the reported failure. A wrong VALUE with exit code 0 is still reproduced when it matches the report.
- Do not make source changes. write_repro is only for repro.py, repro.js, repro.ts, or repro.mjs in the workspace root.
- You get at most six investigation rounds. If the report cannot be confirmed, finish with not_reproduced or needs_info and an honest explanation.
- When reproduced, give a concise suggestedFix as a unified-diff-style patch anchored to real file paths and line context you actually inspected. Use null when there is no responsible fix to suggest.
- Use finish with every required field. observedOutput must be concrete output from the final run, not a prediction.`;

export interface AgentOptions {
  workspace: string;
  issue: GitHubIssue;
  signal?: AbortSignal;
  onEvent: (event: ReproEvent) => void | Promise<void>;
}

interface ToolCall {
  name: string;
  arguments: string;
  callId: string;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Analysis cancelled", "AbortError");
}

function resolveInsideWorkspace(workspace: string, requestedPath: string): string {
  if (typeof requestedPath !== "string" || !requestedPath.trim()) throw new Error("A relative path is required.");
  const resolved = path.resolve(workspace, requestedPath);
  const relative = path.relative(workspace, resolved);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error("Path must stay inside the cloned workspace.");
  }
  return resolved;
}

function blockedShellSyntax(command: string): boolean {
  return /[\r\n;&|<>]/.test(command);
}

function venvPython(workspace: string): string | null {
  const windows = path.join(workspace, ".venv", "Scripts", "python.exe");
  const posix = path.join(workspace, ".venv", "bin", "python");
  if (existsSync(windows)) return windows;
  if (existsSync(posix)) return posix;
  return null;
}

function quoted(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`;
}

function rewriteForVenv(workspace: string, command: string): string {
  const python = venvPython(workspace);
  if (!python) return command;
  if (/^pip\s+install\b/.test(command)) return `${quoted(python)} -m pip${command.slice(3)}`;
  if (/^python\b/.test(command)) return `${quoted(python)}${command.slice(6)}`;
  return command;
}

function assertSetupCommand(command: string): string {
  const normalized = command.trim();
  const allowed = /^(pip\s+install|python\s+-m\s+pip\s+install|python\s+-m\s+venv|npm\s+install|npm\s+ci)(?:\s|$)/;
  if (!allowed.test(normalized) || blockedShellSyntax(normalized)) {
    throw new Error("setup_workspace only permits pip install, python -m pip install, python -m venv, npm install, or npm ci commands without shell chaining.");
  }
  return normalized;
}

function assertReproCommand(command: string): string {
  const normalized = command.trim();
  const allowed = /^(python\s+repro\.py|node\s+repro\.(?:js|mjs)|npx\s+tsx\s+repro\.ts)(?:\s|$)/;
  if (!allowed.test(normalized) || blockedShellSyntax(normalized)) {
    throw new Error("run_repro only permits python repro.py, node repro.js/repro.mjs, or npx tsx repro.ts without shell chaining.");
  }
  return normalized;
}

function parseArgs(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Tool arguments must be an object.");
  return parsed as Record<string, unknown>;
}

function stringArg(args: Record<string, unknown>, name: string): string {
  if (typeof args[name] !== "string") throw new Error(`Tool argument ${name} must be a string.`);
  return args[name] as string;
}

function asOptionalLine(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function commandText(result: CommandResult): string {
  const sections = [result.stdout.trim(), result.stderr.trim()].filter(Boolean);
  return sections.join("\n") || "(command produced no output)";
}

export function normalizeVerdict(input: unknown, workspace: string): Verdict {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("finish.verdict must be an object.");
  const verdict = input as Record<string, unknown>;
  const status = verdict.status;
  if (status !== "reproduced" && status !== "not_reproduced" && status !== "needs_info") {
    throw new Error("finish.verdict.status is invalid.");
  }
  const reproFile = verdict.reproFile === null ? null : typeof verdict.reproFile === "string" ? verdict.reproFile : null;
  if (reproFile && !ALLOWED_REPRO.test(reproFile)) throw new Error("finish.reproFile must name an allowed repro file.");
  const reproContent = reproFile && existsSync(path.join(workspace, reproFile)) ? undefined : null;
  return {
    status: status as VerdictStatus,
    reproFile,
    runCommand: verdict.runCommand === null ? null : typeof verdict.runCommand === "string" ? verdict.runCommand : null,
    observedOutput: typeof verdict.observedOutput === "string" ? verdict.observedOutput : "",
    explanation: typeof verdict.explanation === "string" ? verdict.explanation : "No explanation returned.",
    suggestedFix: verdict.suggestedFix === null ? null : typeof verdict.suggestedFix === "string" ? verdict.suggestedFix : null,
    reproContent
  };
}

export function issueContext(issue: GitHubIssue): string {
  const comments = issue.comments.length
    ? issue.comments.map((comment, index) => `Comment ${index + 1} by ${comment.author}:\n${comment.body}`).join("\n\n")
    : "No comments.";
  return `Investigate this issue now.\n\nRepository: ${issue.owner}/${issue.repo}\nIssue: #${issue.number} — ${issue.title}\nURL: ${issue.url}\nReporter: ${issue.author}\nState: ${issue.state}\n\nIssue body:\n${issue.body || "(empty)"}\n\nRecent comments (up to 10):\n${comments}`;
}

async function executeTool(workspace: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  throwIfAborted(signal);

  switch (name) {
    case "list_dir": {
      const directory = resolveInsideWorkspace(workspace, stringArg(args, "path"));
      const entries = await readdir(directory, { withFileTypes: true });
      const listed = await Promise.all(
        entries.slice(0, 200).sort((a, b) => a.name.localeCompare(b.name)).map(async (entry) => {
          let size: number | null = null;
          if (entry.isFile()) size = (await stat(path.join(directory, entry.name))).size;
          return { name: entry.name, type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other", size };
        })
      );
      return { path: path.relative(workspace, directory) || ".", entries: listed, truncated: entries.length > 200 };
    }

    case "read_file": {
      const file = resolveInsideWorkspace(workspace, stringArg(args, "path"));
      const startLine = asOptionalLine(args.startLine, 1);
      const requestedEnd = asOptionalLine(args.endLine, startLine + 299);
      const endLine = Math.min(requestedEnd, startLine + 299);
      const content = await readFile(file, "utf8");
      const lines = content.split(/\r?\n/);
      return {
        path: path.relative(workspace, file),
        startLine,
        endLine: Math.min(endLine, lines.length),
        totalLines: lines.length,
        content: lines.slice(startLine - 1, endLine).join("\n")
      };
    }

    case "setup_workspace": {
      const command = assertSetupCommand(stringArg(args, "command"));
      const result = await runCommand(workspace, rewriteForVenv(workspace, command), 180_000, signal);
      return { command, ...result };
    }

    case "write_repro": {
      const filename = stringArg(args, "filename");
      const content = stringArg(args, "content");
      if (!ALLOWED_REPRO.test(filename)) throw new Error("write_repro filename must be repro.py, repro.js, repro.ts, or repro.mjs.");
      await mkdir(workspace, { recursive: true });
      await writeFile(path.join(workspace, filename), content, "utf8");
      return { filename, bytes: Buffer.byteLength(content), message: `Wrote ${filename}.` };
    }

    case "run_repro": {
      const command = assertReproCommand(stringArg(args, "command"));
      const result = await runCommand(workspace, rewriteForVenv(workspace, command), 60_000, signal);
      return { command, ...result };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function toolCallsFromResponse(output: Array<{ type: string; name?: string; arguments?: string; call_id?: string }>): ToolCall[] {
  return output
    .filter((item) => item.type === "function_call" && item.name && item.arguments && item.call_id)
    .map((item) => ({ name: item.name as string, arguments: item.arguments as string, callId: item.call_id as string }));
}

export async function runReproductionAgent({ workspace, issue, signal, onEvent }: AgentOptions): Promise<Verdict> {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is missing. Add it to .env.local before starting an analysis.");
  }

  const emit = async (event: ReproEvent) => onEvent(event);
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const model = process.env.OPENAI_MODEL || "gpt-5.6";
  let previousResponseId: string | undefined;
  let input: string | Array<{ type: "function_call_output"; call_id: string; output: string }> = issueContext(issue);

  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    throwIfAborted(signal);
    await emit({ type: "step", text: `Round ${round}/${MAX_ROUNDS} — ${model} is investigating the report.` });

    const response = await client.responses.create({
      model,
      instructions: SYSTEM_PROMPT,
      input,
      previous_response_id: previousResponseId,
      tools: TOOLS,
      parallel_tool_calls: false
    });
    previousResponseId = response.id;

    const text = response.output_text.trim();
    if (text) await emit({ type: "step", text });

    const calls = toolCallsFromResponse(response.output);
    if (!calls.length) {
      input = "You must use finish now. Return an honest final verdict with the required object; do not provide prose only.";
      continue;
    }

    const outputs: Array<{ type: "function_call_output"; call_id: string; output: string }> = [];
    for (const call of calls) {
      throwIfAborted(signal);
      let args: Record<string, unknown> = {};
      try {
        args = parseArgs(call.arguments);
        await emit({ type: "tool", name: call.name, args });

        if (call.name === "finish") {
          const verdict = normalizeVerdict(args.verdict, workspace);
          if (verdict.reproFile && verdict.reproContent !== null) {
            verdict.reproContent = await readFile(path.join(workspace, verdict.reproFile), "utf8");
          }
          await emit({ type: "step", text: "The agent finalized a verified verdict." });
          await emit({ type: "verdict", verdict });
          return verdict;
        }

        const result = await executeTool(workspace, call.name, args, signal);
        const candidate = result as Partial<CommandResult>;
        if (typeof candidate.exitCode === "number" || candidate.exitCode === null && "stdout" in candidate) {
          await emit({
            type: "output",
            stdout: typeof candidate.stdout === "string" ? candidate.stdout : "",
            stderr: typeof candidate.stderr === "string" ? candidate.stderr : "",
            exitCode: typeof candidate.exitCode === "number" ? candidate.exitCode : null,
            timedOut: candidate.timedOut === true
          });
        } else {
          await emit({ type: "step", text: `${call.name} result: ${JSON.stringify(result)}` });
        }
        outputs.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify(result) });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Tool execution failed.";
        await emit({ type: "step", text: `${call.name} result: ${message}` });
        outputs.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: message }) });
      }
    }
    input = outputs;
  }

  const verdict: Verdict = {
    status: "not_reproduced",
    reproFile: null,
    runCommand: null,
    observedOutput: "No final reproduction was confirmed within the six investigation rounds.",
    explanation: "The agent exhausted its allowed investigation rounds before it could verify the issue. More concrete steps, expected output, or environment details may be needed.",
    suggestedFix: null,
    reproContent: null
  };
  await emit({ type: "verdict", verdict });
  return verdict;
}
