import { describe, expect, it } from "vitest";
import { type CfDeployment, type CfVersion, isSplit, mainVersion, parseMessage, stagingDiffers, toWorkerRow, workerEnv } from "./workers.ts";

const SHA_A = "4b19c25e07a1b2c3d4e5f60718293a4b5c6d7e8f";
const SHA_B = "0d2c77e5b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6";
const noPr = () => null;

describe("workerEnv", () => {
  it.each([
    ["production-app", "prd", "app"],
    ["staging-studio-portal-frontend", "stg", "studio-portal-frontend"],
    ["imagizer-proxy-production2", "prd", "imagizer-proxy"],
    ["reels-cdn-proxy-staging", "stg", "reels-cdn-proxy"],
    ["preview-studio-portal-frontend", "other", "preview-studio-portal-frontend"],
    ["cloudspot-persona", "other", "cloudspot-persona"],
  ])("%s → %s/%s", (name, env, app) => {
    expect(workerEnv(name)).toEqual({ env, app });
  });
});

describe("parseMessage", () => {
  it("reads CI's commit, actor and PR title", () => {
    expect(parseMessage(`Commit: ${SHA_A} | By: octocat | PR: Fix | the thing`)).toEqual({ sha: SHA_A, by: "octocat", prTitle: "Fix | the thing" });
  });
  it("works without a PR", () => {
    expect(parseMessage(`Commit: ${SHA_A} | By: octocat`)).toEqual({ sha: SHA_A, by: "octocat", prTitle: null });
  });
  it("ignores free text and short SHAs", () => {
    expect(parseMessage("hotfix from my laptop")).toEqual({ sha: null, by: null, prTitle: null });
    expect(parseMessage("Commit: abc123")).toEqual({ sha: null, by: null, prTitle: null });
    expect(parseMessage(undefined)).toEqual({ sha: null, by: null, prTitle: null });
  });
});

const version = (id: string, sha: string | null, n = 1): CfVersion => ({
  id,
  number: n,
  metadata: { author_email: "ci@cloudspot.io", created_on: "2026-12-01T10:00:00Z", source: "wrangler" },
  annotations: sha ? { "workers/tag": sha.slice(0, 8), "workers/message": `Commit: ${sha} | By: octocat` } : { "workers/message": "by hand" },
});
const deployment = (id: string, at: string, versions: [string, number][], trigger?: string): CfDeployment => ({
  id,
  created_on: at,
  source: "wrangler",
  author_email: "ci@cloudspot.io",
  annotations: trigger ? { "workers/triggered_by": trigger } : undefined,
  versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })),
});

describe("toWorkerRow", () => {
  const pr = { number: 42, title: "Add thing", htmlUrl: "https://github.com/x/pull/42" };
  const prFor = (sha: string) => (sha === SHA_A ? pr : null);

  it("puts the newest deployment live and resolves its PR", () => {
    const row = toWorkerRow(
      { id: "production-app", modified_on: "2026-12-02T00:00:00Z" },
      [deployment("d1", "2026-12-01T00:00:00Z", [["v1", 100]]), deployment("d2", "2026-12-02T00:00:00Z", [["v2", 100]])],
      [version("v1", SHA_B), version("v2", SHA_A, 2)],
      prFor,
    );
    expect(row.env).toBe("prd");
    expect(row.app).toBe("app");
    expect(row.live?.id).toBe("d2");
    expect(mainVersion(row)).toMatchObject({ id: "v2", sha: SHA_A, by: "octocat", tag: SHA_A.slice(0, 8), pr });
    expect(row.deployments.map((d) => d.id)).toEqual(["d2", "d1"]);
  });

  it("orders a gradual rollout's versions by traffic", () => {
    const row = toWorkerRow({ id: "staging-app" }, [deployment("d", "2026-12-01T00:00:00Z", [["v1", 10], ["v2", 90]])], [version("v1", SHA_B), version("v2", SHA_A)], noPr);
    expect(isSplit(row)).toBe(true);
    expect(row.live!.versions.map((v) => v.percentage)).toEqual([90, 10]);
  });

  it("keeps an unknown version and a hand deploy without a SHA", () => {
    const row = toWorkerRow({ id: "staging-app" }, [deployment("d", "2026-12-01T00:00:00Z", [["v9", 100]])], [], noPr);
    expect(mainVersion(row)).toMatchObject({ id: "v9", sha: null, tag: null, by: null });
    const hand = toWorkerRow({ id: "staging-app" }, [deployment("d", "2026-12-01T00:00:00Z", [["v1", 100]])], [version("v1", null)], noPr);
    expect(mainVersion(hand)).toMatchObject({ sha: null, by: "ci@cloudspot.io", message: "by hand" });
  });

  it("is empty for a Worker that was never deployed", () => {
    const row = toWorkerRow({ id: "production-app" }, [], [], noPr, "boom");
    expect(row.live).toBeNull();
    expect(row.error).toBe("boom");
  });
});

describe("stagingDiffers", () => {
  const row = (name: string, sha: string) => toWorkerRow({ id: name }, [deployment("d", "2026-12-01T00:00:00Z", [["v-" + name, 100]])], [version("v-" + name, sha)], noPr);
  it("flags prod Workers whose staging twin runs another commit", () => {
    const out = stagingDiffers([row("production-app", SHA_B), row("staging-app", SHA_A), row("production-checkout-frontend", SHA_A), row("staging-checkout-frontend", SHA_A)]);
    expect([...out.keys()]).toEqual(["app"]);
    expect(out.get("app")?.sha).toBe(SHA_A);
  });
});
