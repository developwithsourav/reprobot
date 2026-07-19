import { appendFile, mkdir, readFile } from "fs/promises";
import path from "path";
import { runReproductionAgent } from "@/lib/agent";
import { isCodexCliAvailable, runCodexAgent } from "@/lib/codexBackend";
import { cleanupWorkspace, cloneRepo, fetchIssue, parseIssueUrl } from "@/lib/github";
import { cancelRunningCommands } from "@/lib/sandbox";
import type { ReproEvent } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const encoder = new TextEncoder();
const demoPath = path.join(process.cwd(), "demo", "recorded.json");

type AgentBackend = "openai" | "codex";

interface BackendChoice {
  backend: AgentBackend;
  notice?: string;
}

const backendUnavailableMessage = "No agent backend is available. Either add OPENAI_API_KEY to .env.local, or install the Codex CLI with `npm i -g @openai/codex` and run `codex login`.";

async function chooseBackend(): Promise<BackendChoice> {
  const configured = process.env.REPRO_BACKEND;
  if (configured && configured !== "openai" && configured !== "codex") {
    throw new Error("REPRO_BACKEND must be either `openai` or `codex`.");
  }

  const hasOpenAiKey = Boolean(process.env.OPENAI_API_KEY);
  if (!configured) {
    if (hasOpenAiKey) return { backend: "openai" };
    if (await isCodexCliAvailable()) return { backend: "codex" };
    throw new Error(backendUnavailableMessage);
  }

  if (configured === "openai") {
    if (hasOpenAiKey) return { backend: "openai" };
    if (await isCodexCliAvailable()) {
      return { backend: "codex", notice: "OPENAI_API_KEY is not configured, so ReproBot is using the available Codex CLI backend." };
    }
    throw new Error(backendUnavailableMessage);
  }

  if (await isCodexCliAvailable()) return { backend: "codex" };
  if (hasOpenAiKey) {
    return { backend: "openai", notice: "The Codex CLI is unavailable, so ReproBot is using the configured OpenAI API backend." };
  }
  throw new Error(backendUnavailableMessage);
}

function sse(event: ReproEvent): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function recordEvent(event: ReproEvent): Promise<void> {
  if (process.env.RECORD_DEMO !== "1") return;
  await mkdir(path.dirname(demoPath), { recursive: true });
  // JSON Lines keeps recording append-only and is also easy to replay.
  await appendFile(demoPath, `${JSON.stringify(event)}\n`, "utf8");
}

async function replayDemo(send: (event: ReproEvent) => Promise<void>, signal: AbortSignal): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(demoPath, "utf8");
  } catch {
    await send({ type: "error", message: "DEMO_MODE is on, but demo/recorded.json has not been recorded yet." });
    return;
  }

  let events: ReproEvent[];
  try {
    const trimmed = raw.trim();
    events = trimmed.startsWith("[")
      ? (JSON.parse(trimmed) as ReproEvent[])
      : trimmed.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as ReproEvent);
  } catch {
    await send({ type: "error", message: "demo/recorded.json is not valid recorded event data." });
    return;
  }

  for (const event of events) {
    if (signal.aborted) return;
    const pace = event.type === "output" ? 600 : event.type === "verdict" ? 350 : 260;
    await delay(pace);
    if (signal.aborted) return;
    await send(event);
  }
}

export async function POST(request: Request): Promise<Response> {
  let body: { issueUrl?: unknown; ref?: unknown };
  try {
    body = (await request.json()) as { issueUrl?: unknown; ref?: unknown };
  } catch {
    return Response.json({ error: "Send a JSON request body." }, { status: 400 });
  }

  if (typeof body.issueUrl !== "string") {
    return Response.json({ error: "issueUrl must be a GitHub issue URL." }, { status: 400 });
  }
  if (body.ref !== undefined && typeof body.ref !== "string") {
    return Response.json({ error: "ref must be a string when provided." }, { status: 400 });
  }

  try {
    parseIssueUrl(body.issueUrl);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Invalid GitHub issue URL." }, { status: 400 });
  }

  const issueUrl = body.issueUrl;
  const ref = typeof body.ref === "string" ? body.ref : undefined;

  const abortController = new AbortController();
  let workspace: string | undefined;
  const abort = () => {
    abortController.abort();
    // Each sandbox command also listens to this signal. Limit the registry sweep
    // to this workspace so cancelling one browser request never stops another.
    if (workspace) cancelRunningCommands(workspace);
  };
  request.signal.addEventListener("abort", abort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = async (event: ReproEvent) => {
        if (abortController.signal.aborted) return;
        controller.enqueue(sse(event));
        await recordEvent(event);
      };

      try {
        if (process.env.DEMO_MODE === "1") {
          await replayDemo(send, abortController.signal);
          return;
        }

        const backend = await chooseBackend();
        if (backend.notice) await send({ type: "step", text: backend.notice });
        await send({ type: "step", text: backend.backend === "codex" ? "Using the Codex CLI backend." : "Using the OpenAI API backend." });

        await send({ type: "step", text: "Fetching the GitHub issue and its recent discussion." });
        const issue = await fetchIssue(issueUrl, abortController.signal);
        await send({ type: "step", text: `Fetched ${issue.owner}/${issue.repo}#${issue.number}: ${issue.title}` });

        await send({ type: "step", text: `Shallow-cloning ${issue.owner}/${issue.repo}${ref ? ` at ${ref}` : ""}.` });
        workspace = await cloneRepo(issue.owner, issue.repo, ref?.trim() || undefined, abortController.signal);
        await send({ type: "step", text: "Repository is ready. Starting the reproduction agent." });

        const agentOptions = {
          workspace,
          issue,
          signal: abortController.signal,
          onEvent: send
        };
        if (backend.backend === "codex") {
          await runCodexAgent(agentOptions);
        } else {
          await runReproductionAgent(agentOptions);
        }
      } catch (error) {
        if (!abortController.signal.aborted) {
          const message = error instanceof Error ? error.message : "Analysis failed unexpectedly.";
          await send({ type: "error", message });
        }
      } finally {
        if (workspace) cancelRunningCommands(workspace);
        if (workspace) await cleanupWorkspace(workspace).catch(() => undefined);
        request.signal.removeEventListener("abort", abort);
        controller.close();
      }
    },
    cancel() {
      abort();
    }
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    }
  });
}
