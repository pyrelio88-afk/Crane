import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CRANE_USER_AGENT } from "./version.ts";

const execFileAsync = promisify(execFile);

export type ForgePlatform = "github" | "gitlab" | "gitea" | "forgejo" | "unknown";

export interface ForgeRemoteInfo {
  platform: ForgePlatform;
  host: string;
  owner: string;
  repo: string;
  remoteUrl: string;
  apiBaseUrl: string;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  state: string;
  url: string;
  headBranch: string;
  baseBranch: string;
  headFromOrigin?: boolean;
  createdAt?: number;
  mergedAt?: number;
  ciStatus?: "success" | "pending" | "failure" | "unknown";
  author?: string;
}

export interface IssueSummary {
  id: string;
  source: "github" | "linear";
  identifier: string;
  title: string;
  body: string;
  url: string;
  labels: string[];
  state: string;
  suggestedBranch: string;
}

export function parseForgeRemoteUrl(remoteUrl: string): ForgeRemoteInfo {
  const trimmed = remoteUrl.trim();
  let host = "";
  let pathPart = "";
  let displayUrl = "";
  let apiHost = "";

  const sshMatch = /^[^/@:\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
  if (sshMatch) {
    host = sshMatch[1].toLowerCase();
    apiHost = host;
    pathPart = sshMatch[2];
    displayUrl = `${host}:${pathPart}`;
  } else {
    try {
      const u = new URL(trimmed);
      if (!["http:", "https:", "ssh:", "git:"].includes(u.protocol)) throw new Error("unsupported Git transport");
      host = u.hostname;
      apiHost = u.protocol === "http:" || u.protocol === "https:" ? u.host : host;
      pathPart = u.pathname.replace(/^\//, "");
      u.username = "";
      u.password = "";
      u.search = "";
      u.hash = "";
      displayUrl = u.toString();
    } catch {}
  }

  pathPart = pathPart.replace(/\.git$/i, "");
  const segs = pathPart.split("/").filter(Boolean);
  const owner = segs.length >= 2 ? segs.slice(0, -1).join("/") : "";
  const repo = segs.at(-1) ?? "";
  const lowerHost = host.toLowerCase();

  let platform: ForgePlatform = "unknown";
  let apiBaseUrl = apiHost ? `https://${apiHost}/api/v1` : "";
  if (lowerHost === "github.com" || lowerHost === "ssh.github.com") {
    platform = "github";
    apiBaseUrl = "https://api.github.com";
  } else if (lowerHost.includes("gitlab")) {
    platform = "gitlab";
    apiBaseUrl = `https://${apiHost}/api/v4`;
  } else if (lowerHost.includes("codeberg.org") || lowerHost.includes("forgejo")) {
    platform = "forgejo";
    apiBaseUrl = `https://${host}/api/v1`;
  } else if (lowerHost.includes("gitea")) {
    platform = "gitea";
    apiBaseUrl = `https://${host}/api/v1`;
  }

  return { platform, host, owner, repo, remoteUrl: displayUrl, apiBaseUrl };
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function isSameProject(source: unknown, target: unknown): boolean {
  return typeof source === "number" && source > 0 && source === target;
}

function pullRequest(pr: any): PullRequestSummary {
  const mergedAt = timestamp(pr.merged_at);
  return {
    number: Number(pr.number),
    title: String(pr.title ?? ""),
    state: mergedAt !== undefined ? "merged" : String(pr.state ?? "open"),
    url: String(pr.html_url ?? ""),
    headBranch: String(pr.head?.ref ?? ""),
    baseBranch: String(pr.base?.ref ?? ""),
    headFromOrigin: isSameProject(pr.head?.repo?.id, pr.base?.repo?.id),
    createdAt: timestamp(pr.created_at),
    mergedAt,
    author: pr.user?.login,
  };
}

export function issueToThreadSpec(issue: IssueSummary): { branch: string; prompt: string; title: string } {
  const branch = issue.suggestedBranch;
  const prompt = [
    `请解决来自 ${issue.source.toUpperCase()} 的工单 ${issue.identifier} (${issue.url}):`,
    `标题: ${issue.title}`,
    issue.labels.length ? `标签: ${issue.labels.join(", ")}` : "",
    issue.body ? `\n工单描述:\n${issue.body.slice(0, 3000)}` : "",
    `\n请先检查代码库现状，设计方案并实施修复，完成相关测试验证。`,
  ].filter(Boolean).join("\n");
  return { branch, prompt, title: `${issue.identifier}: ${issue.title.slice(0, 48)}` };
}

export class ForgeClient {
  private fetchImpl: typeof fetch;

  constructor(opts: { fetch?: typeof fetch } = {}) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async detectRemote(cwd: string): Promise<ForgeRemoteInfo | null> {
    try {
      const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], { cwd, windowsHide: true, timeout: 5_000 });
      return parseForgeRemoteUrl(String(stdout));
    } catch {
      return null;
    }
  }

  private resolveToken(remote: ForgeRemoteInfo, override?: string): string {
    if (override?.trim()) return override.trim();
    const host = new URL(remote.apiBaseUrl).host.toLowerCase();
    if (remote.platform === "github" && host === "api.github.com") return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
    if (remote.platform === "gitlab" && (host === "gitlab.com" || host === process.env.GITLAB_TOKEN_HOST?.toLowerCase())) {
      return process.env.GITLAB_TOKEN || "";
    }
    if ((remote.platform === "gitea" || remote.platform === "forgejo") && host === process.env.GITEA_TOKEN_HOST?.toLowerCase()) {
      return process.env.GITEA_TOKEN || "";
    }
    if ((remote.platform === "gitea" || remote.platform === "forgejo") &&
        (host === "codeberg.org" || host === process.env.FORGEJO_TOKEN_HOST?.toLowerCase())) {
      return process.env.FORGEJO_TOKEN || "";
    }
    return "";
  }

  private request(url: string, init: RequestInit = {}) {
    // Private-Token is a custom header and Fetch does not strip it on cross-origin redirects.
    return this.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
  }

  async listPullRequests(remote: ForgeRemoteInfo, opts: { token?: string; state?: "open" | "closed" | "all" } = {}): Promise<PullRequestSummary[]> {
    if (remote.platform === "unknown" || !remote.owner || !remote.repo) return [];
    const token = this.resolveToken(remote, opts.token);
    const state = opts.state ?? "open";

    if (remote.platform === "github") {
      const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": CRANE_USER_AGENT };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await this.request(`${remote.apiBaseUrl}/repos/${remote.owner}/${remote.repo}/pulls?state=${state}&per_page=20&sort=updated&direction=desc`, { headers });
      if (!res.ok) throw new Error(`GitHub PR list failed (${res.status})`);
      const arr = await res.json() as any[];
      return arr.map(pullRequest);
    }

    if (remote.platform === "gitlab") {
      const pid = encodeURIComponent(`${remote.owner}/${remote.repo}`);
      const headers: Record<string, string> = {};
      if (token) headers["private-token"] = token;
      const glState = state === "open" ? "opened" : state;
      const res = await this.request(`${remote.apiBaseUrl}/projects/${pid}/merge_requests?state=${glState}&per_page=20&order_by=updated_at&sort=desc`, { headers });
      if (!res.ok) throw new Error(`GitLab MR list failed (${res.status})`);
      const arr = await res.json() as any[];
      return arr.map((mr) => ({
        number: Number(mr.iid),
        title: String(mr.title ?? ""),
        state: String(mr.state ?? "opened"),
        url: String(mr.web_url ?? ""),
        headBranch: String(mr.source_branch ?? ""),
        baseBranch: String(mr.target_branch ?? ""),
        headFromOrigin: isSameProject(mr.source_project_id, mr.target_project_id),
        createdAt: timestamp(mr.created_at),
        mergedAt: timestamp(mr.merged_at),
        author: mr.author?.username,
      }));
    }

    if (remote.platform === "gitea" || remote.platform === "forgejo") {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `token ${token}`;
      const res = await this.request(`${remote.apiBaseUrl}/repos/${remote.owner}/${remote.repo}/pulls?state=${state}&limit=20&sort=recentupdate`, { headers });
      if (!res.ok) throw new Error(`${remote.platform} PR list failed (${res.status})`);
      const arr = await res.json() as any[];
      return arr.map(pullRequest);
    }

    return [];
  }

  async createPullRequest(
    remote: ForgeRemoteInfo,
    input: { title: string; body?: string; head: string; base: string; token?: string },
  ): Promise<PullRequestSummary> {
    if (remote.platform === "unknown" || !remote.owner || !remote.repo) {
      throw Object.assign(new Error(`Unsupported remote forge: ${remote.host || "unknown"}`), { status: 400 });
    }
    const token = this.resolveToken(remote, input.token);
    if (!token) {
      const scopeHelp = remote.platform === "github" ? "" : ` (for self-hosted forges, set ${remote.platform.toUpperCase()}_TOKEN_HOST to the API host)`;
      throw Object.assign(new Error(`Missing API token for ${remote.platform}${scopeHelp}`), { status: 400 });
    }

    if (remote.platform === "github") {
      const res = await this.request(`${remote.apiBaseUrl}/repos/${remote.owner}/${remote.repo}/pulls`, {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": CRANE_USER_AGENT,
        },
        body: JSON.stringify({ title: input.title, body: input.body ?? "", head: input.head, base: input.base }),
      });
      const data = await res.json() as any;
      if (!res.ok) throw Object.assign(new Error(`GitHub PR failed (${res.status})`), { status: res.status });
      return {
        number: Number(data.number),
        title: String(data.title),
        state: String(data.state),
        url: String(data.html_url),
        headBranch: input.head,
        baseBranch: input.base,
      };
    }

    if (remote.platform === "gitlab") {
      const pid = encodeURIComponent(`${remote.owner}/${remote.repo}`);
      const res = await this.request(`${remote.apiBaseUrl}/projects/${pid}/merge_requests`, {
        method: "POST",
        headers: { "private-token": token, "content-type": "application/json" },
        body: JSON.stringify({ title: input.title, description: input.body ?? "", source_branch: input.head, target_branch: input.base }),
      });
      const data = await res.json() as any;
      if (!res.ok) throw Object.assign(new Error(`GitLab MR failed (${res.status})`), { status: res.status });
      return {
        number: Number(data.iid),
        title: String(data.title),
        state: String(data.state),
        url: String(data.web_url),
        headBranch: input.head,
        baseBranch: input.base,
      };
    }

    if (remote.platform === "gitea" || remote.platform === "forgejo") {
      const res = await this.request(`${remote.apiBaseUrl}/repos/${remote.owner}/${remote.repo}/pulls`, {
        method: "POST",
        headers: { authorization: `token ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ title: input.title, body: input.body ?? "", head: input.head, base: input.base }),
      });
      const data = await res.json() as any;
      if (!res.ok) throw Object.assign(new Error(`PR failed (${res.status})`), { status: res.status });
      return {
        number: Number(data.number),
        title: String(data.title),
        state: String(data.state),
        url: String(data.html_url),
        headBranch: input.head,
        baseBranch: input.base,
      };
    }

    throw Object.assign(new Error(`Unsupported remote forge: ${remote.host || "unknown"}`), { status: 400 });
  }

  async listGitHubIssues(remote: ForgeRemoteInfo, token?: string): Promise<IssueSummary[]> {
    if (remote.platform !== "github" || !remote.owner || !remote.repo) return [];
    const tk = this.resolveToken(remote, token);
    const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": CRANE_USER_AGENT };
    if (tk) headers.authorization = `Bearer ${tk}`;
    const res = await this.request(`${remote.apiBaseUrl}/repos/${remote.owner}/${remote.repo}/issues?state=open&per_page=25`, { headers });
    if (!res.ok) throw new Error(`GitHub Issues failed (${res.status})`);
    const arr = await res.json() as any[];
    return arr
      .filter((i) => !i.pull_request)
      .map((i) => ({
        id: String(i.id),
        source: "github" as const,
        identifier: `#${i.number}`,
        title: String(i.title ?? ""),
        body: String(i.body ?? ""),
        url: String(i.html_url ?? ""),
        labels: Array.isArray(i.labels) ? i.labels.map((l: any) => String(l?.name ?? l)) : [],
        state: String(i.state ?? "open"),
        suggestedBranch: `issue/${i.number}-${String(i.title ?? "task").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 28)}`,
      }));
  }

  async listLinearIssues(apiKey?: string): Promise<IssueSummary[]> {
    const key = apiKey?.trim() || process.env.LINEAR_API_KEY || "";
    if (!key) return [];
    const query = `query { issues(first: 25, filter: { state: { type: { nin: ["completed", "canceled"] } } }) { nodes { id identifier title description url state { name } labels { nodes { name } } } } }`;
    const res = await this.request("https://api.linear.app/graphql", {
      method: "POST",
      headers: { authorization: key, "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });
    if (!res.ok) throw new Error(`Linear API failed (${res.status})`);
    const data = await res.json() as any;
    const nodes = data?.data?.issues?.nodes ?? [];
    return nodes.map((n: any) => ({
      id: String(n.id),
      source: "linear" as const,
      identifier: String(n.identifier),
      title: String(n.title ?? ""),
      body: String(n.description ?? ""),
      url: String(n.url ?? ""),
      labels: Array.isArray(n.labels?.nodes) ? n.labels.nodes.map((l: any) => String(l.name)) : [],
      state: String(n.state?.name ?? "open"),
      suggestedBranch: `linear/${String(n.identifier).toLowerCase()}`,
    }));
  }
}
