import { ChildProcess, spawn } from "child_process";

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const activeProcesses = new Map<ChildProcess, string>();
const OUTPUT_LIMIT = 10 * 1024;

function appendCapped(current: string, chunk: Buffer | string): string {
  if (current.length >= OUTPUT_LIMIT) return current;
  const text = chunk.toString();
  const next = current + text;
  return next.length > OUTPUT_LIMIT ? `${next.slice(0, OUTPUT_LIMIT)}\n[output truncated]` : next;
}

/** Kills a command shell and all of its descendants, including on Windows. */
export function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;

  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore"
    });
    killer.unref();
    return;
  }

  child.kill("SIGKILL");
}

/** Stops subprocesses that belong to an analysis workspace. */
export function cancelRunningCommands(workspace?: string): void {
  for (const [child, childWorkspace] of activeProcesses) {
    if (!workspace || childWorkspace === workspace) killProcessTree(child);
  }
}

/**
 * Runs a shell command inside an isolated cloned workspace. Output is bounded so
 * a noisy failing program cannot overwhelm either the model context or the UI.
 */
export function runCommand(
  workspace: string,
  command: string,
  timeoutMs = 60_000,
  signal?: AbortSignal
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(command, [], {
      cwd: workspace,
      shell: true,
      windowsHide: true,
      env: { ...process.env, CI: "1", GIT_TERMINAL_PROMPT: "0" }
    });

    activeProcesses.set(child, workspace);

    const settle = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortHandler);
      activeProcesses.delete(child);
      resolve({ exitCode, stdout, stderr, timedOut });
    };

    const abortHandler = () => {
      stderr = appendCapped(stderr, "\n[command cancelled]");
      killProcessTree(child);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stderr = appendCapped(stderr, `\n[command timed out after ${timeoutMs / 1000}s]`);
      killProcessTree(child);
    }, timeoutMs);

    if (signal?.aborted) abortHandler();
    signal?.addEventListener("abort", abortHandler, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendCapped(stderr, chunk);
    });
    child.on("error", (error: Error) => {
      stderr = appendCapped(stderr, error.message);
    });
    child.on("close", (code: number | null) => settle(code));
  });
}
