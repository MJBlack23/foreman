// A small stand-in for the Cloudflare Workers API, for trying the Workers page
// without a token: `pnpm fake-cloudflare`, then start the dashboard with
// CLOUDFLARE_API_BASE=http://127.0.0.1:7898 CLOUDFLARE_API_TOKEN=fake-token CLOUDFLARE_ACCOUNT_ID=fake.

import { createServer } from "node:http";

const PORT = Number(process.env.FAKE_CF_PORT ?? 7898);
const SHAS = [
  "49c739a5b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6",
  "128a0ed5b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6",
  "bed95ad5b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6",
];
const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

interface Fake {
  versions: { id: string; sha: string | null; h: number; by: string; message?: string }[];
  deployments: { h: number; versions: [number, number][]; trigger?: string }[];
}

const APPS = ["app", "checkout-frontend", "studio-portal-frontend", "order-status-frontend", "darkroom"];
const workers = new Map<string, Fake>();
APPS.forEach((app, i) => {
  workers.set(`staging-${app}`, {
    versions: [
      { id: `${app}-s1`, sha: SHAS[2]!, h: 50 + i, by: "octocat" },
      { id: `${app}-s2`, sha: i % 2 ? SHAS[1]! : SHAS[0]!, h: 3 + i, by: "hubot" },
    ],
    deployments: [
      { h: 50 + i, versions: [[0, 100]] },
      { h: 3 + i, versions: [[1, 100]] },
    ],
  });
  workers.set(`production-${app}`, {
    versions: [
      { id: `${app}-p1`, sha: SHAS[2]!, h: 48 + i, by: "octocat" },
      { id: `${app}-p2`, sha: SHAS[1]!, h: 20 + i, by: "hubot" },
    ],
    deployments:
      app === "darkroom"
        ? [{ h: 48, versions: [[0, 100]] }, { h: 2, versions: [[1, 90], [0, 10]] }]
        : app === "checkout-frontend"
          ? [{ h: 48, versions: [[0, 100]] }, { h: 20, versions: [[1, 100]] }, { h: 1, versions: [[0, 100]], trigger: "rollback" }]
          : [{ h: 48 + i, versions: [[0, 100]] }, { h: 20 + i, versions: [[1, 100]] }],
  });
});
workers.set("imagizer-proxy-production2", { versions: [{ id: "img-1", sha: null, h: 400, by: "ops@cloudspot.io", message: "manual deploy" }], deployments: [{ h: 400, versions: [[0, 100]] }] });
workers.set("preview-studio-portal-frontend", { versions: [{ id: "pv-1", sha: SHAS[0]!, h: 6, by: "octocat" }], deployments: [{ h: 6, versions: [[0, 100]] }] });

const send = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

createServer((req, res) => {
  if (req.headers.authorization !== "Bearer fake-token") return send(res, 403, { success: false, errors: [{ message: "Authentication error" }] });
  const url = new URL(req.url ?? "/", "http://x");
  const m = url.pathname.match(/^\/accounts\/[^/]+\/workers\/scripts(?:\/([^/]+)\/(deployments|versions)(?:\/([^/]+))?)?$/);
  if (!m) return send(res, 404, { success: false, errors: [{ message: "not found" }] });
  const [, name, what, versionId] = m;
  if (!name) return send(res, 200, { success: true, result: [...workers.keys()].map((id) => ({ id, modified_on: ago(1) })) });
  const w = workers.get(decodeURIComponent(name));
  if (!w) return send(res, 404, { success: false, errors: [{ message: "no such worker" }] });
  const ver = (v: Fake["versions"][number], n: number) => ({
    id: v.id,
    number: n + 1,
    metadata: { author_email: "ci@cloudspot.io", created_on: ago(v.h), source: "wrangler" },
    annotations: v.sha
      ? { "workers/tag": v.sha.slice(0, 8), "workers/message": `Commit: ${v.sha} | By: ${v.by}` }
      : { "workers/message": v.message ?? "" },
  });
  if (what === "versions") {
    if (versionId) {
      const i = w.versions.findIndex((v) => v.id === versionId);
      return i < 0 ? send(res, 404, { success: false, errors: [{ message: "no version" }] }) : send(res, 200, { success: true, result: ver(w.versions[i]!, i) });
    }
    return send(res, 200, { success: true, result: { items: w.versions.map(ver).reverse() } });
  }
  send(res, 200, {
    success: true,
    result: {
      deployments: w.deployments.map((d, i) => ({
        id: `${name}-dep-${i}`,
        created_on: ago(d.h),
        source: d.trigger === "rollback" ? "dash" : "wrangler",
        author_email: "ci@cloudspot.io",
        annotations: d.trigger ? { "workers/triggered_by": d.trigger } : { "workers/triggered_by": "deployment" },
        versions: d.versions.map(([i, percentage]) => ({ version_id: w.versions[i]!.id, percentage })),
      })),
    },
  });
}).listen(PORT, "127.0.0.1", () => console.log(`fake Cloudflare API on http://127.0.0.1:${PORT}`));
