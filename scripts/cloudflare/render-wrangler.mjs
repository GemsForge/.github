#!/usr/bin/env node
// Build a temporary Wrangler config for one deploy target from a repository's
// committed template config plus per-environment settings. The committed config
// holds no client values; the GitHub environment supplies them at deploy time.
//
// Usage:
//   node render-wrangler.mjs --target <name> [--config wrangler.jsonc] [--out <file>]
//
// Settings (environment variables, normally GitHub environment vars/secrets):
//   CF_WORKER_NAME        required  Worker name (lowercase letters, digits, hyphens)
//   CF_D1_DATABASE_NAME   required when the config declares a D1 database
//   CF_D1_DATABASE_ID     required when the config declares a D1 database (secret)
//   CF_R2_BUCKET_NAME     optional  bucket to bind; replaces any committed R2 bindings
//   CF_R2_BINDING         optional  binding name for that bucket (default MEDIA)
//
// The generated config always has workers_dev=false, keep_vars=true and no
// vars, routes or env blocks, so dashboard-managed routes, variables and
// secrets survive every deploy. Writes GitHub step outputs when available.
import { readFile, writeFile, appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BINDING = /^[A-Za-z_][A-Za-z0-9_]*$/;

function checkName(label, value, pattern = NAME, rule = "lowercase letters, numbers, and hyphens") {
  if (value !== undefined && !pattern.test(value)) throw new Error(`${label} must use ${rule}.`);
  return value;
}

/** Index of the next character that isn't whitespace or inside a comment. */
function nextToken(text, i) {
  while (i < text.length) {
    if (/\s/.test(text[i])) i++;
    else if (text[i] === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; }
    else if (text[i] === "/" && text[i + 1] === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i += 2; }
    else break;
  }
  return i;
}

/** Remove // and /* *\/ comments and trailing commas outside strings. */
export function stripJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i++; }
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === "/" && next === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (ch === "/" && next === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
    if (ch === ",") {
      // A trailing comma: only whitespace or comments before the closing } or ].
      const after = text[nextToken(text, i + 1)];
      if (after === "}" || after === "]") continue;
    }
    out += ch;
  }
  return out;
}

export function parseJsonc(text) {
  return JSON.parse(stripJsonc(text));
}

/** Pure transform: committed config + settings -> deploy config. Throws on bad input. */
export function renderConfig(config, env) {
  const get = (name) => env[name]?.trim() || undefined;
  const workerName = get("CF_WORKER_NAME");
  if (!workerName) throw new Error("Missing deployment setting: CF_WORKER_NAME");
  if (!NAME.test(workerName)) throw new Error("CF_WORKER_NAME must use lowercase letters, numbers, and hyphens.");

  const out = structuredClone(config);
  out.name = workerName;
  out.workers_dev = false;
  out.keep_vars = true;
  for (const key of ["vars", "route", "routes", "env"]) delete out[key];

  const databases = out.d1_databases ?? [];
  if (databases.length > 1) throw new Error("The template config may declare at most one D1 database.");
  let d1 = null;
  if (databases.length === 1) {
    const missing = ["CF_D1_DATABASE_NAME", "CF_D1_DATABASE_ID"].filter((name) => !get(name));
    if (missing.length) throw new Error(`Missing deployment settings: ${missing.join(", ")}`);
    databases[0].database_name = checkName("CF_D1_DATABASE_NAME", get("CF_D1_DATABASE_NAME"));
    databases[0].database_id = get("CF_D1_DATABASE_ID");
    d1 = { binding: databases[0].binding, name: databases[0].database_name };
  }

  const bucket = checkName("CF_R2_BUCKET_NAME", get("CF_R2_BUCKET_NAME"));
  const binding = checkName("CF_R2_BINDING", get("CF_R2_BINDING"), BINDING, "letters, numbers and underscores, not starting with a number");
  if (bucket) out.r2_buckets = [{ binding: binding || "MEDIA", bucket_name: bucket }];

  return { config: out, d1 };
}

function parseArgs(argv) {
  const args = { config: "wrangler.jsonc" };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!["--target", "--config", "--out"].includes(key)) throw new Error(`Unknown argument: ${key}`);
    const value = argv[++i];
    if (!value) throw new Error(`${key} needs a value.`);
    args[key.slice(2)] = value;
  }
  if (!args.target || !NAME.test(args.target)) throw new Error("--target is required (lowercase letters, numbers, hyphens).");
  args.out ??= `.wrangler.${args.target}.generated.jsonc`;
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const source = parseJsonc(await readFile(resolve(args.config), "utf8"));
  const { config, d1 } = renderConfig(source, process.env);
  await writeFile(resolve(args.out), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `config=${args.out}\nhas-d1=${d1 ? "true" : "false"}\nd1-name=${d1?.name ?? ""}\n`);
  }
  process.stdout.write(`Generated ${args.out} for ${args.target}${d1 ? " (with D1)" : ""}.\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
