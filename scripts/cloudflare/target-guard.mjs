#!/usr/bin/env node
// Refuse a deploy whose target, GitHub environment and ref don't belong together,
// before any environment (and its secrets) is entered.
//
// Rules:
//   - The environment is the target itself or "<client>-<target>": a staging run
//     can never enter "production" or "acme-production", whatever a caller passes.
//   - Production deploys only from master.
//
// Usage (environment variables): TARGET, ENVIRONMENT, GITHUB_REF.
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PRODUCTION_REF = "refs/heads/master";

/** Throws when this target may not deploy to this environment from this ref. */
export function checkTarget({ target, environment, ref }) {
  if (!target || !NAME.test(target)) throw new Error("target must use lowercase letters, numbers and hyphens.");
  if (!environment) throw new Error("environment is required.");
  if (environment !== target && !environment.endsWith(`-${target}`)) {
    throw new Error(`Refusing to deploy target "${target}" to environment "${environment}": the environment must be "${target}" or "<client>-${target}".`);
  }
  if (target === "production" && ref !== PRODUCTION_REF) {
    throw new Error(`Refusing to deploy production from ${ref || "an unknown ref"}: production deploys only from master.`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    checkTarget({ target: process.env.TARGET, environment: process.env.ENVIRONMENT, ref: process.env.GITHUB_REF });
    process.stdout.write(`Target ${process.env.TARGET} may deploy to ${process.env.ENVIRONMENT} from ${process.env.GITHUB_REF}.\n`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
