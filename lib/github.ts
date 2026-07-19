import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { runCommand } from "@/lib/sandbox";
import type { GitHubIssue } from "@/lib/types";

const ISSUE_URL = /^https:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)\/?(?:[?#].*)?$/i;

interface GitHubApiIssue {
  title?: string;
  body?: string | null;
  state?: string;
  html_url?: string;
  user?: { login?: string } | null;
  comments_url?: string;
}

interface GitHubApiComment {
  body?: string | null;
  created_at?: string;
  user?: { login?: string } | null;
}

export function parseIssueUrl(issueUrl: string): { owner: string; repo: string; number: number } {
  const match = issueUrl.trim().match(ISSUE_URL);
  if (!match) {
    throw new Error("Enter a GitHub issue URL like https://github.com/owner/repo/issues/123.");
  }

  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

async function githubGet<T>(url: string, signal?: AbortSignal): Promise<T> {
  const headers: HeadersInit = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ReproBot-Build-Week"
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

  const response = await fetch(url, { headers, signal, cache: "no-store" });
  if (response.status === 404) {
    throw new Error("GitHub could not find that issue or repository (404). Check the URL and repository access.");
  }
  if (!response.ok) {
    throw new Error(`GitHub API request failed (${response.status}): ${await response.text()}`);
  }
  return (await response.json()) as T;
}

export async function fetchIssue(issueUrl: string, signal?: AbortSignal): Promise<GitHubIssue> {
  const { owner, repo, number } = parseIssueUrl(issueUrl);
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`;
  const issue = await githubGet<GitHubApiIssue>(base, signal);
  const comments = await githubGet<GitHubApiComment[]>(`${base}/comments?per_page=10`, signal);

  return {
    owner,
    repo,
    number,
    url: issue.html_url ?? issueUrl,
    title: issue.title ?? "Untitled issue",
    body: issue.body ?? "",
    state: issue.state ?? "unknown",
    author: issue.user?.login ?? "unknown",
    comments: comments.slice(0, 10).map((comment) => ({
      author: comment.user?.login ?? "unknown",
      body: comment.body ?? "",
      createdAt: comment.created_at ?? ""
    }))
  };
}

export async function cloneRepo(owner: string, repo: string, ref?: string, signal?: AbortSignal): Promise<string> {
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("Invalid GitHub repository identifier.");
  }
  if (ref && !/^[A-Za-z0-9_./-]+$/.test(ref)) {
    throw new Error("The git ref contains unsupported characters.");
  }

  const workspace = await mkdtemp(path.join(tmpdir(), "reprobot-"));
  const source = `https://github.com/${owner}/${repo}.git`;
  const refArgument = ref ? ` --branch "${ref}"` : "";
  const result = await runCommand(workspace, `git clone --depth 1${refArgument} "${source}" .`, 180_000, signal);

  if (result.exitCode !== 0 || result.timedOut) {
    await rm(workspace, { recursive: true, force: true });
    const output = (result.stderr || result.stdout).trim();
    throw new Error(`Could not clone ${owner}/${repo}${ref ? ` at ${ref}` : ""}.${output ? ` ${output}` : ""}`);
  }

  return workspace;
}

export async function cleanupWorkspace(workspace: string): Promise<void> {
  await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
}
