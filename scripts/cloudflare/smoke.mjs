#!/usr/bin/env node
// Smoke-check a deployed site. Generic checks only; a repository adds its own
// app-specific checks through the workflow's smoke-command input.
//
// Settings (environment variables):
//   SITE_HOST              required  the only host this check may call (no https://)
//   SMOKE_BASE_URL         optional  defaults to https://$SITE_HOST; must match SITE_HOST
//   SMOKE_JSON_PATHS       optional  comma-separated paths that must return 2xx JSON
//   SMOKE_DENIED_PATHS     optional  comma-separated paths that must refuse an
//                                    unsigned request (HTTP 302, 401 or 403)
//   SMOKE_FORBIDDEN_TEXT   optional  text that must NOT appear on the homepage,
//                                    e.g. a template placeholder such as "Your Business Name"
//   CF_ACCESS_CLIENT_ID    optional  Cloudflare Access service token for a site behind
//   CF_ACCESS_CLIENT_SECRET          Access; set both or neither. Sent on / and the JSON
//                                    paths only: denied paths stay unsigned, so "/" there
//                                    confirms Access still refuses an anonymous visitor.
//
// Always checks that / returns an HTML document with a <title>. Redirects are not
// followed: SITE_HOST must be the host that serves the site (if the apex
// redirects to www, set SITE_HOST to the www host).
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const list = (value) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);

export function smokeTarget(env) {
  const host = env.SITE_HOST?.trim().toLowerCase();
  if (!host) throw new Error("Set SITE_HOST in the GitHub environment.");
  const base = env.SMOKE_BASE_URL?.trim() || `https://${host}`;
  let url;
  try { url = new URL(base); } catch { throw new Error("SMOKE_BASE_URL must be a valid HTTPS URL."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("SMOKE_BASE_URL must be an HTTPS origin without credentials, path, query, or fragment.");
  }
  if (url.hostname.toLowerCase() !== host) throw new Error(`Refusing to run: ${url.hostname} is not SITE_HOST.`);
  return url;
}

export function accessHeaders(env) {
  const id = env.CF_ACCESS_CLIENT_ID?.trim();
  const secret = env.CF_ACCESS_CLIENT_SECRET?.trim();
  if (!id && !secret) return {};
  if (!id || !secret) throw new Error("Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or neither.");
  return { "cf-access-client-id": id, "cf-access-client-secret": secret };
}

export async function runSmokeChecks({ env = process.env, fetchImpl = fetch, log = (line) => process.stdout.write(`${line}\n`) } = {}) {
  const base = smokeTarget(env);
  const access = accessHeaders(env);
  const get = (path, accept, signed = true) => fetchImpl(new URL(path, base), {
    headers: { accept, ...(signed ? access : {}) }, redirect: "manual", signal: AbortSignal.timeout(10_000),
  });

  const home = await get("/", "text/html");
  if (Object.keys(access).length && [301, 302, 303, 307, 308].includes(home.status)) {
    throw new Error(`/ redirected (HTTP ${home.status}) despite the Access service token: check the Access application has a Service Auth policy for it.`);
  }
  if (!home.ok) throw new Error(`/ returned HTTP ${home.status}.`);
  if (!home.headers.get("content-type")?.includes("text/html")) throw new Error("/ did not return HTML.");
  const html = await home.text();
  if (!/<html[\s>]/i.test(html) || !/<title[\s>]/i.test(html)) throw new Error("/ did not return a rendered site document.");
  const forbidden = env.SMOKE_FORBIDDEN_TEXT?.trim();
  if (forbidden && html.includes(forbidden)) throw new Error("/ still shows template placeholder text; load the client's content first.");
  log(`PASS / (${home.status})`);

  for (const path of list(env.SMOKE_JSON_PATHS)) {
    const response = await get(path, "application/json");
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}.`);
    try { await response.json(); } catch { throw new Error(`${path} did not return JSON.`); }
    log(`PASS ${path} (${response.status})`);
  }

  for (const path of list(env.SMOKE_DENIED_PATHS)) {
    const response = await get(path, "application/json", false);
    if (![302, 401, 403].includes(response.status)) throw new Error(`${path} should refuse an unsigned request, got HTTP ${response.status}.`);
    log(`PASS ${path} refuses unsigned access (${response.status})`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runSmokeChecks().catch((error) => {
    console.error(`Smoke checks failed: ${error.message}`);
    process.exitCode = 1;
  });
}
