# ReproBot 🐛→✅

**Turn a GitHub issue report into a verified, executable bug reproduction.**

[![OpenAI Build Week](https://img.shields.io/badge/OpenAI-Build%20Week%202026-74aa9c)](https://openai.devpost.com/)
[![Built with Codex](https://img.shields.io/badge/built%20with-Codex%20%2B%20GPT--5.6-10a37f)](#built-with-codex-and-gpt-56)
[![Next.js 14](https://img.shields.io/badge/Next.js-14-black)](https://nextjs.org/)
[![Demo video](https://img.shields.io/badge/demo-YouTube-red)](https://youtu.be/RJqRyzjNonU)

Every maintainer knows the pain: *"it crashes sometimes"* — no version, no snippet, no way to run it. ReproBot closes the gap between a vague bug report and proof. Paste an issue URL; a GPT-5.6 agent reads the issue, clones the repository, writes the **smallest possible reproduction script**, **actually executes it** in a sandbox, and iterates until the observed failure matches the report. You get evidence, not speculation.

▶️ **[Watch the 2-minute demo](https://youtu.be/RJqRyzjNonU)**

| | |
|---|---|
| ![Home](docs/screenshot-home.png) | ![Verdict](docs/screenshot-verdict.png) |
| *Paste an issue + optional version ref* | *Verified verdict: repro script, real output, suggested fix* |

## Quickstart

```bash
git clone https://github.com/developwithsourav/reprobot
cd reprobot
npm install
npm run dev        # open http://localhost:3000
```

Pick ONE agent backend:

- **Codex CLI (free with a ChatGPT plan):** `npm i -g @openai/codex && codex login` — used automatically when no API key is set.
- **OpenAI API:** put `OPENAI_API_KEY=...` in `.env.local`.

No key and no CLI? Set `DEMO_MODE=1` in `.env.local` to replay a real recorded run deterministically.

**Try these real, verified demo issues:**

| Issue | Pin ref | Bug |
|---|---|---|
| [more-itertools#561](https://github.com/more-itertools/more-itertools/issues/561) | `v8.10.0` | `zip_broadcast(strict=True)` silently returns wrong data instead of raising |
| [dateutil#233](https://github.com/dateutil/dateutil/issues/233) | `2.5.2` | Parsing an unambiguous date raises `ValueError: month must be in 1..12` |
| [lodash#2768](https://github.com/lodash/lodash/issues/2768) | `4.16.4` | `_.isFunction(async function(){})` returns `false` |

## How it works

```mermaid
flowchart LR
    A[GitHub issue URL + ref] --> B[Fetch issue and comments]
    B --> C[Shallow-clone repo into temp workspace]
    C --> D{GPT-5.6 agent loop}
    D -->|list_dir / read_file| D
    D -->|write_repro| E[repro.py / repro.js]
    E -->|run_repro in sandbox| F[Captured stdout / stderr / exit code]
    F -->|compare vs report| D
    D -->|finish| G[Verdict: Reproduced / Not reproduced / Needs info + suggested fix]
```

The agent's key discipline: **a reproduction only counts if the script ran and its observed failure matches the report** — including "wrong value with exit code 0" bugs. If it can't confirm within six investigation rounds, it says so honestly.

## Features

- Accepts a public GitHub issue URL and an optional branch/tag ref (pin the version the reporter actually used).
- Fetches the issue body plus up to ten recent comments from GitHub.
- Shallow-clones the repository into a temporary workspace.
- Gives the agent constrained file, install, write, and execution tools (allowlist-only commands, timeouts, output caps, path containment).
- Requires a real execution before it can mark a report as reproduced; wrong values count as failures even at exit code `0`.
- Streams inspection, tool calls, output, and a structured verdict over SSE into a live agent log.
- Returns the minimal script, run command, observed output, explanation, an optional unified-diff fix proposal, and a one-click "copy as issue comment".
- Demo recording/replay via `RECORD_DEMO=1` and `DEMO_MODE=1`.

## Two ways to run the agent

### Codex CLI backend

Free with a ChatGPT plan — great if you have no API credits:

```bash
npm i -g @openai/codex
codex login
```

When `OPENAI_API_KEY` is absent, ReproBot automatically uses Codex CLI if `codex --version` succeeds. It runs `codex exec` inside the temporary cloned workspace and streams its JSONL events into the same UI.

### OpenAI API backend

```bash
# .env.local
OPENAI_API_KEY=your_key_here
OPENAI_MODEL=gpt-5.6   # optional, default
```

ReproBot picks the OpenAI backend whenever the key is set; otherwise Codex CLI. Force a choice with `REPRO_BACKEND=codex` or `REPRO_BACKEND=openai`; if the preferred backend is unavailable but the other works, it falls back transparently.

Optional: `GITHUB_TOKEN` raises GitHub API rate limits.

## Architecture

| Module | Responsibility |
|---|---|
| `lib/github.ts` | Issue/comment fetching, shallow clone at pinned ref |
| `lib/agent.ts` | GPT-5.6 tool-calling loop (Responses API): `list_dir`, `read_file`, `setup_workspace`, `write_repro`, `run_repro`, `finish` |
| `lib/codexBackend.ts` | Same contract, powered by `codex exec --json` (JSONL event mapping, verdict extraction) |
| `lib/sandbox.ts` | Subprocess execution: Windows-safe process-tree kills, timeouts, 10 KB output caps |
| `app/api/analyze/route.ts` | SSE streaming, cancellation, demo record/replay, workspace cleanup |
| `components/reprobot-app.tsx` | Live agent log + verdict card UI |

## Security note

ReproBot executes repository code locally in subprocesses. Command tools are intentionally allowlisted (`pip/npm install` for setup, `repro.*` scripts for execution) and everything runs from a temporary cloned workspace — but this is still a developer-machine tool: only analyze repositories you are comfortable cloning and executing. Use a disposable VM or container for untrusted repositories.

## Limitations

- Repositories requiring credentials, services, browsers, GPUs, or non-allowlisted setup commands may not reproduce.
- Depth-one checkout: historical refs must be branch/tag names.
- The agent is limited to six investigation rounds and may return `needs_info` when an issue lacks actionable details.
- GitHub's unauthenticated API limits apply without `GITHUB_TOKEN`.

## Team

Built for **OpenAI Build Week 2026** (Developer Tools track) by:

- **Sourav Upadhyay** — [@developwithsourav](https://github.com/developwithsourav) — product design, agent/verification design, testing, demo
- **Manish Joshi** — teammate & co-designer

We designed the product, made the engineering and safety decisions, curated and verified the demo issues, and directed the build — with Codex doing the code generation, as this hackathon intends. Details below.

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
