import { describe, expect, it } from "vitest";
import { loadWorkersConfig, WorkersService } from "./workers.ts";

const SHA = "4b19c25e07a1b2c3d4e5f60718293a4b5c6d7e8f";
const ok = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 });
const fail = (status: number, message: string) => new Response(JSON.stringify({ success: false, errors: [{ message }] }), { status });

const prs = { get: () => null, onResolved: () => () => {} };
const config = { token: "secret-token", accountId: "acct", apiBase: "https://cf.test", missing: [] };

function fakeFetch(routes: Record<string, () => Response>) {
  const calls: { url: string; auth: string | null }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    const path = url.replace("https://cf.test", "");
    calls.push({ url: path, auth: new Headers(init?.headers).get("authorization") });
    const r = routes[path];
    return r ? r() : fail(404, `no route ${path}`);
  }) as typeof fetch;
  return { impl, calls };
}

describe("loadWorkersConfig", () => {
  it("needs a token and account", () => {
    expect(loadWorkersConfig({}).missing).toEqual(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);
    expect(loadWorkersConfig({ CLOUDFLARE_API_TOKEN: " t ", CLOUDFLARE_ACCOUNT_ID: "a" })).toMatchObject({ token: "t", missing: [] });
  });
  it("only sends the token to https or this machine", () => {
    const env = { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" };
    expect(loadWorkersConfig({ ...env, CLOUDFLARE_API_BASE: "http://127.0.0.1:7898/" }).apiBase).toBe("http://127.0.0.1:7898");
    expect(loadWorkersConfig({ ...env, CLOUDFLARE_API_BASE: "http://evil.example" }).missing).toEqual(["CLOUDFLARE_API_BASE (must be https or localhost)"]);
  });
});

describe("WorkersService", () => {
  const base = "/accounts/acct/workers/scripts";
  const routes = {
    [base]: () => ok([{ id: "production-app" }, { id: "staging-app" }]),
    [`${base}/production-app/deployments`]: () =>
      ok({ deployments: [{ id: "d1", created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: "v1", percentage: 100 }] }] }),
    [`${base}/production-app/versions?per_page=25`]: () =>
      ok({ items: [{ id: "v1", number: 3, annotations: { "workers/tag": SHA.slice(0, 8), "workers/message": `Commit: ${SHA} | By: octocat` } }] }),
    [`${base}/staging-app/deployments`]: () => fail(500, "internal"),
  };

  it("reads each Worker's deployments and versions with the token", async () => {
    const { impl, calls } = fakeFetch(routes);
    const svc = new WorkersService(config, prs, impl);
    await svc.ensureFresh();
    const p = svc.payload();
    expect(p.state).toBe("live");
    expect(p.workers.map((w) => [w.name, w.env])).toEqual([["production-app", "prd"], ["staging-app", "stg"]]);
    expect(p.workers[0]!.live!.versions[0]).toMatchObject({ sha: SHA, by: "octocat", number: 3 });
    // One Worker failing doesn't sink the rest.
    expect(p.workers[1]!.error).toBe("Cloudflare answered 500: internal");
    expect(calls.every((c) => c.auth === "Bearer secret-token")).toBe(true);
  });

  it("caches, and refetches only versions it hasn't seen", async () => {
    const { impl, calls } = fakeFetch(routes);
    const svc = new WorkersService(config, prs, impl);
    await svc.ensureFresh();
    const n = calls.length;
    await svc.ensureFresh();
    expect(calls.length).toBe(n);
    // A forced refresh right away is ignored too (10 s floor).
    await svc.ensureFresh(true);
    expect(calls.length).toBe(n);
  });

  it("explains a refused token without echoing it", async () => {
    const { impl } = fakeFetch({ [base]: () => fail(403, "Authentication error for secret-token") });
    const svc = new WorkersService(config, prs, impl);
    await svc.ensureFresh();
    const p = svc.payload();
    expect(p.state).toBe("error");
    expect(p.message).toContain("Workers Scripts → Read");
    expect(p.message).not.toContain("secret-token");
  });

  it("does nothing when not configured", async () => {
    const { impl, calls } = fakeFetch(routes);
    const svc = new WorkersService({ ...config, token: null, missing: ["CLOUDFLARE_API_TOKEN"] }, prs, impl);
    await svc.ensureFresh();
    expect(calls).toEqual([]);
    expect(svc.payload()).toMatchObject({ configured: false, missing: ["CLOUDFLARE_API_TOKEN"] });
  });
});
