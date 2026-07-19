# ReproBot

ReproBot turns a GitHub issue report into a minimal, executable, and evidence-backed bug reproduction. It fetches the issue context, shallow-clones the repository, lets GPT-5.6 inspect the relevant code through constrained tools, writes a repro script, runs it, and streams the complete investigation back to the browser.

## Features

- Accepts a public GitHub issue URL and an optional branch/tag ref.
- Fetches the issue body plus up to ten recent comments from GitHub.
- Shallow-clones the repository into a temporary workspace.
- Gives the agent constrained file, install, write, and execution tools.
- Requires a real execution before it can mark a report as reproduced.
- Treats incorrect values as failures even if the process exits with code `0`.
- Streams inspection, tool calls, output, and a structured verdict over SSE.
- Returns the minimal script, run command, observed output, explanation, and an optional unified-diff-style fix proposal.
- Includes demo recording/replay controls with `RECORD_DEMO=1` and `DEMO_MODE=1`.

## Install and run

```bash
npm install
```

Create `.env.local` from the example. You can use either a logged-in Codex CLI or an OpenAI API key.

```bash
# Optional: raises GitHub rate limits and can read issue metadata available to the token.
GITHUB_TOKEN=
```

Then start the app:

```bash
npm run dev
```

Open `http://localhost:3000`, paste an issue URL, optionally provide a git ref, and select **Reproduce**.

Example issue URL format:

```text
https://github.com/pallets/flask/issues/5793
https://github.com/owner/repository/issues/123
```

## Two ways to run the agent

### Codex CLI backend

The Codex backend is free with a ChatGPT plan and is a great option for users who do not have OpenAI API credits. Install and authenticate the CLI once:

```bash
npm i -g @openai/codex
codex login
```

When `OPENAI_API_KEY` is absent, ReproBot automatically uses Codex CLI if `codex --version` succeeds. It runs `codex exec` inside the temporary cloned workspace and streams its JSONL events to the same UI.

### OpenAI API backend

To use the existing OpenAI function-calling backend, add this to `.env.local`:

```bash
OPENAI_API_KEY=your_key_here
# Optional: defaults to gpt-5.6
OPENAI_MODEL=gpt-5.6
```

By default, ReproBot chooses the OpenAI backend whenever this key is set; otherwise it chooses Codex CLI. Set `REPRO_BACKEND=codex` or `REPRO_BACKEND=openai` to express a preference. If the preferred backend is unavailable but the other is usable, ReproBot transparently uses the available backend.

## Demo mode

Set `RECORD_DEMO=1` to append streamed events to `demo/recorded.json` as JSON Lines. Set `DEMO_MODE=1` to skip live API work and replay that recording with natural pacing. This is useful for a deterministic product demo.

## Security note

ReproBot executes repository code locally in subprocesses. Its agent command tools are intentionally allowlisted and all commands run from a temporary cloned workspace, but this is still a developer-machine tool: only analyze repositories you are comfortable cloning and executing. Use a disposable VM or container for untrusted repositories.

## Limitations

- Repositories requiring credentials, services, browsers, GPUs, or non-allowlisted setup commands may not reproduce.
- Cloning uses a depth-one checkout, so historical commit refs may need a branch/tag that supports shallow cloning.
- The agent is limited to six investigation rounds and may return `needs_info` when an issue lacks actionable details.
- GitHub’s unauthenticated API limits apply when `GITHUB_TOKEN` is not configured.

## Built with Codex and GPT-5.6

This project was built for **OpenAI Build Week** — and Codex is on both sides of it: Codex built ReproBot, and ReproBot can run on Codex.

### How Codex built this app

The entire core of ReproBot came out of a **single Codex session** (OpenAI Codex CLI v0.144.6, model `gpt-5.6-terra`, reasoning effort xhigh — Session ID `019f7b55-8ec6-7a42-a47b-42eb6b13840c`, submitted with our Devpost entry):

- **Prompt 1 (master build):** we handed Codex a detailed product spec; it generated the complete app — the GitHub ingestion (`lib/github.ts`), the Windows-safe execution sandbox with process-tree kills and output caps (`lib/sandbox.ts`), the GPT-5.6 tool-calling agent loop over the Responses API (`lib/agent.ts`), the SSE streaming route with cancellation and demo record/replay (`app/api/analyze/route.ts`), and the full UI (`components/reprobot-app.tsx`) — and verified `npm run build` passed before finishing.
- **Prompt 2 (same session):** Codex added the zero-cost Codex CLI backend (`lib/codexBackend.ts`) so the agent can run on a ChatGPT plan instead of API credits.
- **Prompt 3 (same session):** after live testing surfaced a verdict-parsing edge case (absolute `reproFile` paths) and noisy command rendering, Codex fixed both.

### Where Codex accelerated the workflow

Codex took the project from an empty repository to a passing production build in a single session — the tool-calling loop, SSE plumbing, and subprocess sandboxing would each have been an afternoon of careful work by hand. It also caught things we didn't ask for, like pinning Next.js to a security-patched release.

### Key decisions we (the humans) made

- **Verification-first design:** a reproduction only counts if the script *ran* and its observed failure matches the report — including "wrong value with exit code 0" bugs.
- **Pinned refs:** analyze the version the reporter actually used, so historical bugs reproduce deterministically.
- **Allowlist-only execution:** setup commands limited to `pip/npm install`, run commands limited to `repro.*` scripts, with timeouts, output caps, and workspace path containment.
- **Honest verdicts:** `not_reproduced` / `needs_info` are first-class outcomes — the agent is instructed never to claim success it didn't observe.

### How GPT-5.6 contributes to the final result

GPT-5.6 is the model **inside** the product: it reads the issue, explores the cloned repo via tools, writes the minimal repro, and judges whether the observed output matches the report — via the OpenAI Responses API (`gpt-5.6`) or via Codex CLI (`gpt-5.6-terra`), whichever backend you run.
