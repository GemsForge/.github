import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseJsonc, renderConfig } from "./render-wrangler.mjs";
import { accessHeaders, runSmokeChecks, smokeTarget } from "./smoke.mjs";
import { checkTarget } from "./target-guard.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const template = {
  name: "site-dev",
  main: "worker/index.ts",
  workers_dev: true,
  vars: { SITE_NAME: "Your Business Name" },
  routes: [{ pattern: "example.com/*" }],
  env: { other: {} },
  d1_databases: [{ binding: "DB", database_name: "dev", database_id: "REPLACE", migrations_dir: "migrations" }],
};
const settings = { CF_WORKER_NAME: "acme-staging", CF_D1_DATABASE_NAME: "acme-db", CF_D1_DATABASE_ID: "id-123" };

test("parseJsonc keeps strings and drops comments and trailing commas", () => {
  const value = parseJsonc('{\n // note\n "a": "http://x//y", /* block */ "b": [1, 2,],\n}');
  assert.deepEqual(value, { a: "http://x//y", b: [1, 2] });
});

test("parseJsonc keeps commas inside strings and drops one before a comment", () => {
  const value = parseJsonc('{ "a": "x,}", "b": "y, ]", "c": [1, /* last */ ], }');
  assert.deepEqual(value, { a: "x,}", b: "y, ]", c: [1] });
});

test("renderConfig fills per-environment values and strips dashboard-owned keys", () => {
  const { config, d1 } = renderConfig(template, { ...settings, CF_R2_BUCKET_NAME: "acme-media" });
  assert.equal(config.name, "acme-staging");
  assert.equal(config.workers_dev, false);
  assert.equal(config.keep_vars, true);
  for (const key of ["vars", "routes", "env"]) assert.equal(key in config, false);
  assert.deepEqual(config.d1_databases[0], { binding: "DB", database_name: "acme-db", database_id: "id-123", migrations_dir: "migrations" });
  assert.deepEqual(config.r2_buckets, [{ binding: "MEDIA", bucket_name: "acme-media" }]);
  assert.deepEqual(d1, { binding: "DB", name: "acme-db" });
  assert.equal(template.name, "site-dev", "input is not mutated");
});

test("renderConfig works without D1 or R2", () => {
  const { config, d1 } = renderConfig({ name: "x", main: "w.ts" }, { CF_WORKER_NAME: "plain-site" });
  assert.equal(d1, null);
  assert.equal("r2_buckets" in config, false);
});

test("renderConfig refuses missing or unsafe settings", () => {
  assert.throws(() => renderConfig(template, {}), /CF_WORKER_NAME/);
  assert.throws(() => renderConfig(template, { ...settings, CF_WORKER_NAME: "Bad_Name" }), /lowercase/);
  assert.throws(() => renderConfig(template, { CF_WORKER_NAME: "ok" }), /CF_D1_DATABASE_NAME, CF_D1_DATABASE_ID/);
  assert.throws(() => renderConfig({ d1_databases: [{}, {}] }, settings), /at most one/);
  assert.throws(() => renderConfig(template, { ...settings, CF_D1_DATABASE_NAME: "db --remote x" }), /CF_D1_DATABASE_NAME must use/);
  assert.throws(() => renderConfig(template, { ...settings, CF_R2_BUCKET_NAME: "Media Bucket" }), /CF_R2_BUCKET_NAME must use/);
  assert.throws(() => renderConfig(template, { ...settings, CF_R2_BUCKET_NAME: "m", CF_R2_BINDING: "1x" }), /CF_R2_BINDING must use/);
});

test("CLI writes a private config file and step outputs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gf-render-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "wrangler.jsonc"), `// committed template\n${JSON.stringify(template)}`);
  const output = join(dir, "out.txt");
  writeFileSync(output, "");
  execFileSync("node", [join(here, "render-wrangler.mjs"), "--target", "staging"], {
    cwd: dir, env: { ...process.env, ...settings, GITHUB_OUTPUT: output },
  });
  const file = join(dir, ".wrangler.staging.generated.jsonc");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).name, "acme-staging");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(readFileSync(output, "utf8"), /has-d1=true\nd1-name=acme-db/);
});

test("smokeTarget only allows the configured host over HTTPS", () => {
  assert.equal(smokeTarget({ SITE_HOST: "Staging.Example.com" }).href, "https://staging.example.com/");
  assert.throws(() => smokeTarget({}), /SITE_HOST/);
  assert.throws(() => smokeTarget({ SITE_HOST: "a.com", SMOKE_BASE_URL: "https://b.com" }), /Refusing/);
  assert.throws(() => smokeTarget({ SITE_HOST: "a.com", SMOKE_BASE_URL: "http://a.com" }), /HTTPS origin/);
  assert.throws(() => smokeTarget({ SITE_HOST: "a.com", SMOKE_BASE_URL: "https://a.com/x" }), /HTTPS origin/);
});

function fakeSite(routes) {
  return async (url) => {
    const route = routes[url.pathname];
    if (!route) return new Response("missing", { status: 404 });
    return new Response(route.body ?? "", { status: route.status ?? 200, headers: { "content-type": route.type ?? "application/json" } });
  };
}
const page = { type: "text/html; charset=utf-8", body: "<!doctype html><html><head><title>Acme</title></head><body>Acme Tax</body></html>" };
const env = { SITE_HOST: "acme.example.com", SMOKE_JSON_PATHS: "/api/settings", SMOKE_DENIED_PATHS: "/api/admin/me" };

test("runSmokeChecks passes a healthy site", async () => {
  const lines = [];
  await runSmokeChecks({ env, log: (l) => lines.push(l), fetchImpl: fakeSite({ "/": page, "/api/settings": { body: "{}" }, "/api/admin/me": { status: 302 } }) });
  assert.equal(lines.length, 3);
});

test("runSmokeChecks fails on placeholders, bad JSON and open admin", async () => {
  const ok = { "/": page, "/api/settings": { body: "{}" }, "/api/admin/me": { status: 403 } };
  const run = (routes, extra = {}) => runSmokeChecks({ env: { ...env, ...extra }, log: () => {}, fetchImpl: fakeSite({ ...ok, ...routes }) });
  await assert.rejects(run({}, { SMOKE_FORBIDDEN_TEXT: "Acme Tax" }), /placeholder/);
  await assert.rejects(run({ "/api/settings": { body: "not json" } }), /did not return JSON/);
  await assert.rejects(run({ "/api/admin/me": { status: 200 } }), /should refuse/);
  await assert.rejects(run({ "/": { type: "text/plain", body: "hi" } }), /did not return HTML/);
});

test("runSmokeChecks signs / and JSON paths with an Access service token, never denied paths", async () => {
  const seen = [];
  const site = fakeSite({ "/": page, "/api/settings": { body: "{}" }, "/api/admin/me": { status: 302 } });
  const fetchImpl = (url, init) => { seen.push([url.pathname, init.headers["cf-access-client-id"]]); return site(url, init); };
  await runSmokeChecks({ env: { ...env, CF_ACCESS_CLIENT_ID: "id.access", CF_ACCESS_CLIENT_SECRET: "s3cret" }, log: () => {}, fetchImpl });
  assert.deepEqual(seen, [["/", "id.access"], ["/api/settings", "id.access"], ["/api/admin/me", undefined]]);
});

test("runSmokeChecks reports an Access redirect and a half-configured token", async () => {
  const signed = { ...env, CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "s" };
  await assert.rejects(runSmokeChecks({ env: signed, log: () => {}, fetchImpl: fakeSite({ "/": { status: 302 } }) }), /Service Auth policy/);
  assert.deepEqual(accessHeaders({}), {});
  assert.throws(() => accessHeaders({ CF_ACCESS_CLIENT_ID: "id" }), /both/);
  assert.throws(() => accessHeaders({ CF_ACCESS_CLIENT_SECRET: "s" }), /both/);
});

test("checkTarget keeps each target in its own environments", () => {
  const master = "refs/heads/master";
  for (const [target, environment, ref] of [
    ["staging", "staging", "refs/heads/feat/9-x"],
    ["staging", "acme-staging", "refs/heads/staging"],
    ["production", "production", master],
    ["production", "acme-production", master],
  ]) assert.doesNotThrow(() => checkTarget({ target, environment, ref }), `${target} -> ${environment}`);
  assert.throws(() => checkTarget({ target: "staging", environment: "production", ref: "refs/heads/feat/9-x" }), /Refusing to deploy target "staging"/);
  assert.throws(() => checkTarget({ target: "staging", environment: "acme-production", ref: "refs/heads/staging" }), /Refusing/);
  assert.throws(() => checkTarget({ target: "production", environment: "acme-staging", ref: master }), /Refusing/);
  assert.throws(() => checkTarget({ target: "production", environment: "production", ref: "refs/heads/staging" }), /only from master/);
  assert.throws(() => checkTarget({ target: "Prod", environment: "Prod", ref: master }), /lowercase/);
});
