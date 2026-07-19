export type VerdictStatus = "reproduced" | "not_reproduced" | "needs_info";

export interface Verdict {
  status: VerdictStatus;
  reproFile: string | null;
  runCommand: string | null;
  observedOutput: string;
  explanation: string;
  suggestedFix: string | null;
  reproContent?: string | null;
}

export type ReproEvent =
  | { type: "step"; text: string }
  | { type: "tool"; name: string; args: Record<string, unknown> }
  | { type: "output"; stdout: string; stderr: string; exitCode: number | null; timedOut?: boolean }
  | { type: "verdict"; verdict: Verdict }
  | { type: "error"; message: string };

export interface GitHubIssue {
  owner: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  body: string;
  state: string;
  author: string;
  comments: Array<{ author: string; body: string; createdAt: string }>;
}
