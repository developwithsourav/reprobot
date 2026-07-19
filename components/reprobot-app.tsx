"use client";

import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import type { ReproEvent, Verdict } from "@/lib/types";

const sampleIssue = "https://github.com/pallets/flask/issues/5793";

type LogItem = ReproEvent & { id: string };

function eventIcon(event: ReproEvent): string {
  if (event.type === "tool") {
    return ({ list_dir: "▦", read_file: "⌘", setup_workspace: "↓", write_repro: "✎", run_repro: "▶", codex_command: "▶", finish: "✓" } as Record<string, string>)[event.name] ?? "·";
  }
  if (event.type === "output") return "›";
  if (event.type === "verdict") return event.verdict.status === "reproduced" ? "✓" : "!";
  if (event.type === "error") return "!";
  const text = event.text.toLowerCase();
  if (text.includes("fetch")) return "↙";
  if (text.includes("clone")) return "◇";
  if (text.includes("round")) return "◌";
  return "·";
}

function toolLabel(name: string): string {
  return ({
    list_dir: "List directory",
    read_file: "Read file",
    setup_workspace: "Set up workspace",
    write_repro: "Write reproduction",
    run_repro: "Run reproduction",
    codex_command: "Run command",
    finish: "Create verdict"
  } as Record<string, string>)[name] ?? name;
}

function statusCopy(status: Verdict["status"]): { title: string; sub: string; className: string; glyph: string } {
  if (status === "reproduced") return { title: "Reproduced", sub: "Failure verified", className: "status-green", glyph: "✓" };
  if (status === "needs_info") return { title: "Needs info", sub: "Cannot verify yet", className: "status-amber", glyph: "?" };
  return { title: "Not reproduced", sub: "Failure not verified", className: "status-red", glyph: "×" };
}

function highlightedLine(line: string, index: number): React.ReactNode {
  const tokens = line.split(/(\/\/.*$|#.*$|`[^`]*`|'[^']*'|"[^"]*"|\b(?:const|let|var|function|return|import|from|require|def|class|if|else|try|except|throw|new|await|async|True|False|None|null|undefined)\b|\b\d+(?:\.\d+)?\b)/g);
  return (
    <span className="code-line" key={index}>
      <span className="line-number">{index + 1}</span>
      <span>
        {tokens.map((token, tokenIndex) => {
          let className = "";
          if (/^(\/\/|#)/.test(token)) className = "syntax-comment";
          else if (/^['"`]/.test(token)) className = "syntax-string";
          else if (/^\d/.test(token)) className = "syntax-number";
          else if (/^(const|let|var|function|return|import|from|require|def|class|if|else|try|except|throw|new|await|async|True|False|None|null|undefined)$/.test(token)) className = "syntax-keyword";
          return <span className={className} key={tokenIndex}>{token}</span>;
        })}
      </span>
    </span>
  );
}

function CodeBlock({ code, title, diff = false }: { code: string; title?: string; diff?: boolean }) {
  return (
    <div className={`code-shell ${diff ? "diff-shell" : ""}`}>
      {title ? <div className="code-caption">{title}</div> : null}
      <pre>
        <code>
          {code.split("\n").map((line, index) => (
            diff ? <span className={`diff-line ${line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-remove" : ""}`} key={index}>{line || " "}</span> : highlightedLine(line, index)
          ))}
        </code>
      </pre>
    </div>
  );
}

function outputText(event: Extract<ReproEvent, { type: "output" }>): string {
  const pieces = [
    `$ exit ${event.exitCode ?? "?"}${event.timedOut ? " · timed out" : ""}`,
    event.stdout && `stdout\n${event.stdout}`,
    event.stderr && `stderr\n${event.stderr}`
  ].filter(Boolean);
  return pieces.join("\n\n");
}

function markdownComment(verdict: Verdict): string {
  const status = verdict.status === "reproduced" ? "Reproduced" : verdict.status === "needs_info" ? "Needs info" : "Not reproduced";
  const language = verdict.reproFile?.split(".").pop() === "py" ? "python" : verdict.reproFile?.split(".").pop() ?? "text";
  const script = verdict.reproContent ? `\n\n### Minimal reproduction\n\n\`\`\`${language}\n${verdict.reproContent}\n\`\`\`` : "";
  const command = verdict.runCommand ? `\n\n### Run command\n\n\`\`${verdict.runCommand}\`\`` : "";
  const output = verdict.observedOutput ? `\n\n### Observed output\n\n\`\`\`text\n${verdict.observedOutput}\n\`\`\`` : "";
  return `## ReproBot verdict: ${status}\n\n${verdict.explanation}${script}${command}${output}`;
}

export function ReproBotApp() {
  const [issueUrl, setIssueUrl] = useState("");
  const [ref, setRef] = useState("");
  const [events, setEvents] = useState<LogItem[]>([]);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [events]);

  const latestRepro = useMemo(() => {
    if (verdict?.reproContent) return verdict.reproContent;
    const write = [...events].reverse().find((event): event is LogItem & Extract<ReproEvent, { type: "tool" }> => event.type === "tool" && event.name === "write_repro");
    return write && typeof write.args.content === "string" ? write.args.content : null;
  }, [events, verdict]);

  function addEvent(event: ReproEvent) {
    setEvents((current) => [...current, { ...event, id: `${Date.now()}-${Math.random()}` }]);
    if (event.type === "verdict") setVerdict(event.verdict);
    if (event.type === "error") setError(event.message);
  }

  async function startAnalysis(event: FormEvent) {
    event.preventDefault();
    const trimmedUrl = issueUrl.trim();
    if (!/^https:\/\/(?:www\.)?github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+\/?(?:[?#].*)?$/i.test(trimmedUrl)) {
      setError("Paste a GitHub issue URL, for example github.com/owner/repo/issues/123.");
      return;
    }

    const abortController = new AbortController();
    abortRef.current = abortController;
    setRunning(true);
    setError(null);
    setVerdict(null);
    setEvents([]);
    setCopied(false);

    try {
      const response = await fetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ issueUrl: trimmedUrl, ref: ref.trim() || undefined }),
        signal: abortController.signal
      });
      if (!response.ok || !response.body) {
        let message = "Unable to start analysis.";
        try {
          const payload = (await response.json()) as { error?: string };
          message = payload.error || message;
        } catch {
          // A non-JSON proxy error is still shown as the friendly default.
        }
        throw new Error(message);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split("\n\n");
        buffer = chunks.pop() ?? "";
        for (const chunk of chunks) {
          const data = chunk.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
          if (!data) continue;
          try {
            addEvent(JSON.parse(data) as ReproEvent);
          } catch {
            // Ignore a malformed streaming frame rather than losing the rest of the run.
          }
        }
      }
    } catch (caught) {
      if (!abortController.signal.aborted) {
        const message = caught instanceof Error ? caught.message : "Unable to start analysis.";
        setError(message);
        addEvent({ type: "error", message });
      }
    } finally {
      if (abortRef.current === abortController) abortRef.current = null;
      setRunning(false);
    }
  }

  function stopAnalysis() {
    abortRef.current?.abort();
    addEvent({ type: "step", text: "Analysis stopped. Any running reproduction command was cancelled." });
  }

  async function copyComment() {
    if (!verdict) return;
    await navigator.clipboard.writeText(markdownComment({ ...verdict, reproContent: latestRepro }));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  const currentStatus = verdict ? statusCopy(verdict.status) : null;

  return (
    <main className="min-h-screen overflow-hidden bg-[#080b0d] text-slate-100">
      <div className="absolute inset-0 -z-10 bg-[radial-gradient(ellipse_80%_35%_at_50%_-8%,rgba(90,224,147,0.14),transparent)]" />
      <div className="mx-auto max-w-[1440px] px-5 pb-10 pt-6 sm:px-8 lg:px-10">
        <header className="flex items-center justify-between border-b border-white/[0.08] pb-6">
          <div className="flex items-center gap-3">
            <div className="grid h-9 w-9 place-items-center rounded-xl bg-[#9dffc2] text-lg font-black text-[#07120b] shadow-[0_0_30px_rgba(157,255,194,0.25)]">R</div>
            <span className="text-lg font-semibold tracking-tight">ReproBot</span>
            <span className="hidden rounded-full border border-white/[0.10] bg-white/[0.03] px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.18em] text-slate-400 sm:block">Build Week</span>
          </div>
          <span className="font-mono text-[11px] text-slate-500">local verification engine</span>
        </header>

        <section className="mx-auto max-w-4xl pb-8 pt-16 text-center sm:pt-20">
          <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-emerald-300/[0.14] bg-emerald-300/[0.06] px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-emerald-200/80">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-300 shadow-[0_0_10px_#86efac]" /> Agentic repro verification
          </div>
          <h1 className="text-balance text-4xl font-semibold leading-[1.06] tracking-[-0.055em] text-white sm:text-6xl">Turn an issue report into a <span className="text-[#9dffc2]">verified failure.</span></h1>
          <p className="mx-auto mt-5 max-w-2xl text-pretty text-sm leading-6 text-slate-400 sm:text-base">Verified bug reproductions from GitHub issues — powered by GPT-5.6</p>

          <form className="mx-auto mt-9 flex max-w-4xl flex-col gap-2 rounded-2xl border border-white/[0.12] bg-[#101518] p-2 shadow-glow sm:flex-row" onSubmit={startAnalysis}>
            <label className="flex min-w-0 flex-1 items-center gap-2 rounded-xl bg-black/20 px-3">
              <span className="text-slate-500">↗</span>
              <input value={issueUrl} onChange={(e) => setIssueUrl(e.target.value)} disabled={running} aria-label="GitHub issue URL" className="h-12 min-w-0 flex-1 bg-transparent font-mono text-sm text-slate-100 outline-none placeholder:text-slate-600" placeholder={sampleIssue} />
            </label>
            <label className="flex items-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.025] px-3 sm:w-40">
              <span className="font-mono text-[10px] uppercase text-slate-500">ref</span>
              <input value={ref} onChange={(e) => setRef(e.target.value)} disabled={running} aria-label="Optional git ref" className="h-12 min-w-0 flex-1 bg-transparent font-mono text-xs text-slate-200 outline-none placeholder:text-slate-600" placeholder="optional" />
            </label>
            <button type={running ? "button" : "submit"} onClick={running ? stopAnalysis : undefined} className={`h-12 rounded-xl px-5 text-sm font-semibold transition ${running ? "bg-rose-400 text-rose-950 hover:bg-rose-300" : "bg-[#9dffc2] text-[#07120b] hover:bg-[#c4ffda]"}`}>
              {running ? "Stop" : "Reproduce"}
            </button>
          </form>
          {error ? <p className="mt-3 text-sm text-rose-300">{error}</p> : null}
        </section>

        <section className="mx-auto mb-8 grid max-w-4xl grid-cols-1 overflow-hidden rounded-xl border border-white/[0.08] bg-white/[0.025] sm:grid-cols-3">
          {[
            ["01", "Read the issue", "Fetch context and discussion"],
            ["02", "Write a minimal repro", "Inspect only what matters"],
            ["03", "Execute & verify", "Compare reality to the report"]
          ].map(([number, title, text], index) => (
            <div className={`flex gap-3 px-5 py-4 ${index ? "border-t border-white/[0.08] sm:border-l sm:border-t-0" : ""}`} key={number}>
              <span className="font-mono text-xs text-[#9dffc2]">{number}</span>
              <div><p className="text-sm font-medium text-slate-200">{title}</p><p className="mt-0.5 text-xs text-slate-500">{text}</p></div>
            </div>
          ))}
        </section>

        <section className="grid min-h-[540px] grid-cols-1 overflow-hidden rounded-2xl border border-white/[0.10] bg-[#0d1214] shadow-glow lg:grid-cols-[1.05fr_0.95fr]">
          <div className="flex min-h-[500px] flex-col border-b border-white/[0.08] lg:border-b-0 lg:border-r">
            <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-4">
              <div><p className="text-sm font-semibold">Live agent log</p><p className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">{running ? "streaming workspace events" : events.length ? "analysis transcript" : "waiting for an issue"}</p></div>
              <span className={`h-2 w-2 rounded-full ${running ? "bg-[#9dffc2] shadow-[0_0_12px_#9dffc2]" : "bg-slate-700"}`} />
            </div>
            <div className="flex-1 overflow-y-auto p-4 sm:p-5">
              {!events.length ? (
                <div className="grid h-full min-h-[365px] place-items-center text-center">
                  <div><div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl border border-dashed border-white/[0.12] font-mono text-slate-500">›_</div><p className="mt-4 text-sm text-slate-400">Your inspection trail will stream here.</p><p className="mt-1 text-xs text-slate-600">We clone, inspect, execute, and keep the evidence.</p></div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {events.map((event) => (
                    <div className={`log-row ${event.type === "error" ? "log-error" : ""}`} key={event.id}>
                      <span className="log-icon">{eventIcon(event)}</span>
                      <div className="min-w-0 flex-1">
                        {event.type === "step" ? <p className="text-sm leading-5 text-slate-300">{event.text}</p> : null}
                        {event.type === "tool" ? <><p className="text-sm font-medium text-slate-200">{toolLabel(event.name)}</p><p className="mt-0.5 truncate font-mono text-[11px] text-slate-500">{event.name === "codex_command" && typeof event.args.command === "string" ? `$ ${event.args.command}` : JSON.stringify(event.args)}</p></> : null}
                        {event.type === "output" ? <details open={Boolean(event.stderr || event.exitCode)}><summary className="cursor-pointer list-none text-sm font-medium text-slate-200"><span className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-[#9dffc2]" />Command output <span className="font-mono text-[10px] text-slate-500">exit {event.exitCode ?? "?"}{event.timedOut ? " · timeout" : ""}</span></summary><pre className="log-output">{outputText(event)}</pre></details> : null}
                        {event.type === "verdict" ? <p className="text-sm font-medium text-[#9dffc2]">Verdict received: {statusCopy(event.verdict.status).title}</p> : null}
                        {event.type === "error" ? <p className="text-sm text-rose-300">{event.message}</p> : null}
                      </div>
                    </div>
                  ))}
                  <div ref={logEndRef} />
                </div>
              )}
            </div>
          </div>

          <aside className="min-h-[500px] bg-[#0a0f11]">
            <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-4"><div><p className="text-sm font-semibold">Reproduction verdict</p><p className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">evidence, not speculation</p></div>{verdict ? <span className="font-mono text-[10px] text-slate-500">FINAL</span> : null}</div>
            {!verdict ? (
              <div className="grid min-h-[430px] place-items-center p-8 text-center"><div><div className="mx-auto grid h-14 w-14 place-items-center rounded-full border border-white/[0.10] bg-white/[0.025] text-xl text-slate-600">✓</div><p className="mt-5 text-sm font-medium text-slate-400">No verdict yet</p><p className="mx-auto mt-2 max-w-xs text-xs leading-5 text-slate-600">When a run finishes, its minimal script, actual output, and proposed fix will land here.</p></div></div>
            ) : (
              <div className="space-y-5 p-5">
                <div className={`flex items-center gap-3 rounded-xl border px-4 py-3 ${currentStatus?.className}`}><span className="grid h-9 w-9 place-items-center rounded-lg bg-black/20 text-lg font-semibold">{currentStatus?.glyph}</span><div><p className="text-lg font-semibold leading-5">{currentStatus?.title}</p><p className="mt-0.5 text-xs opacity-75">{currentStatus?.sub}</p></div></div>
                <p className="text-sm leading-6 text-slate-300">{verdict.explanation}</p>
                {latestRepro ? <div><p className="section-label">{verdict.reproFile ?? "repro script"}</p><CodeBlock code={latestRepro} title="minimal reproduction" /></div> : null}
                {verdict.runCommand ? <div><p className="section-label">run command</p><div className="command-chip"><span>$</span>{verdict.runCommand}</div></div> : null}
                {verdict.observedOutput ? <div><p className="section-label">observed output</p><CodeBlock code={verdict.observedOutput} title="actual process output" /></div> : null}
                {verdict.suggestedFix ? <div><p className="section-label">suggested fix</p><CodeBlock code={verdict.suggestedFix} title="unified diff proposal" diff /></div> : null}
                <button type="button" onClick={copyComment} className="flex w-full items-center justify-center gap-2 rounded-xl border border-white/[0.12] bg-white/[0.04] px-4 py-3 text-sm font-medium text-slate-200 transition hover:bg-white/[0.08]"><span>{copied ? "✓" : "⧉"}</span>{copied ? "Copied issue comment" : "Copy as issue comment"}</button>
              </div>
            )}
          </aside>
        </section>
      </div>
    </main>
  );
}
