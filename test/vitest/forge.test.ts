// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { ForgeClient, parseForgeRemoteUrl } from "../../src/forge.ts";

afterEach(() => vi.unstubAllEnvs());

it("removes secret fields from forge remote URLs and matches GitHub's exact host", () => {
  const sentinel = randomUUID();
  const remote = parseForgeRemoteUrl(`https://name:${sentinel}@github.com/org/app.git?access_token=${sentinel}#${sentinel}`);
  expect(remote).toMatchObject({ platform: "github", owner: "org", repo: "app", remoteUrl: "https://github.com/org/app.git" });
  expect(JSON.stringify(remote)).not.toContain(sentinel);
  expect(parseForgeRemoteUrl("https://github.com.example.test/org/app.git").platform).toBe("unknown");
});

it("only sends environment tokens to their configured forge and refuses redirects", async () => {
  const sentinel = randomUUID();
  vi.stubEnv("GITLAB_TOKEN", sentinel);
  vi.stubEnv("GITLAB_TOKEN_HOST", "gitlab.internal.example.test:8443");
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json([]));
  const forge = new ForgeClient({ fetch: request });
  await forge.listPullRequests(parseForgeRemoteUrl("https://gitlab.example.test/org/app"));
  expect(request.mock.calls[0]?.[1]?.headers).toEqual({});
  await forge.listPullRequests(parseForgeRemoteUrl("https://gitlab.internal.example.test:8443/org/app"));
  expect(request.mock.calls[1]?.[0]).toMatch(/^https:\/\/gitlab\.internal\.example\.test:8443\//);
  expect(request.mock.calls[1]?.[1]).toMatchObject({ redirect: "error", headers: { "private-token": sentinel } });
  expect(request.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal);
});

it("normalizes merged PRs separately from closed PRs and identifies head repositories", async () => {
  const created = "2026-01-01T00:00:00Z";
  const merged = "2026-01-03T00:00:00Z";
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json([
    { number: 1, state: "closed", created_at: created, merged_at: merged, head: { ref: "feature", repo: { id: 11 } }, base: { ref: "main", repo: { id: 11 } } },
    { number: 2, state: "closed", merged_at: null, head: { ref: "feature", repo: { id: 11 } }, base: { ref: "main", repo: { id: 11 } } },
    { number: 3, state: "closed", merged_at: merged, head: { ref: "feature", repo: { id: 12 } }, base: { ref: "main", repo: { id: 11 } } },
  ]));
  const forge = new ForgeClient({ fetch: request });
  const rows = await forge.listPullRequests(parseForgeRemoteUrl("https://github.com/org/app"), { state: "all" });
  expect(request.mock.calls[0]?.[0]).toContain("state=all");
  expect(rows).toMatchObject([
    { number: 1, state: "merged", headFromOrigin: true, createdAt: Date.parse(created), mergedAt: Date.parse(merged) },
    { number: 2, state: "closed", headFromOrigin: true, mergedAt: undefined },
    { number: 3, state: "merged", headFromOrigin: false },
  ]);
});
