// Opens, or updates, one story and one pull request when a shared package has a
// newer release. Used by .github/workflows/package-update.yml; the guide is in
// the README, "Shared package updates".
//
// Run it from the root of the repository that uses the package:
//   PACKAGE=@gemsforge/messenger GITHUB_REPOSITORY=owner/repo GH_TOKEN=... \
//     DRY_RUN=true node <this repository>/scripts/package-update/package-update.mjs
//
// What it never does: merge, deploy, force-push, run a package's install
// scripts, or change another direct dependency. It has no code path for them.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoKey } from "../commit-policy.mjs";

const VENDOR = "vendor/gemsforge";
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const GROUPS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
// GitHub rejects an issue or pull request body over 65,536 characters.
const NOTES_LIMIT = 40_000;

/** Orders two X.Y.Z versions: negative when a is older than b. */
export function compareVersions(a, b) {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number));
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/** "@gemsforge/messenger" -> "gemsforge-messenger", the name npm pack uses. */
export const packageSlug = (name) => name.replace(/^@/, "").replace("/", "-");

/** Published, stable releases of one package, newest first. Tags are "<package>@X.Y.Z". */
export function packageReleases(releases, name) {
  return releases
    .filter((release) => !release.draft && !release.prerelease && release.tag_name.startsWith(`${name}@`))
    .map((release) => ({ ...release, version: release.tag_name.slice(name.length + 1) }))
    .filter((release) => STABLE.test(release.version))
    .sort((a, b) => compareVersions(b.version, a.version));
}

/** The version a package.json installs from vendor/gemsforge/. */
export function installedVersion(manifest, name) {
  const spec = GROUPS.map((group) => manifest[group]?.[name]).find(Boolean);
  if (!spec) throw new Error(`${name} is not in package.json. Connect this repository to the package first.`);
  const prefix = `file:${VENDOR}/${packageSlug(name)}-`;
  const version = spec.replace(/^file:\.\//, "file:").startsWith(prefix) && spec.endsWith(".tgz")
    ? spec.replace(/^file:\.\//, "file:").slice(prefix.length, -".tgz".length) : "";
  if (!STABLE.test(version)) throw new Error(`${name} is installed from "${spec}", expected ${prefix}X.Y.Z.tgz.`);
  return version;
}

/** Throws unless the bytes match a sha256sum file ("<hex>  <file name>"). */
export function verifyChecksum(bytes, checksumText, fileName) {
  const [, expected, listed] = /^([a-f0-9]{64})(?:[ \t]+\*?(\S+))?\s*$/i.exec(checksumText) ?? [];
  if (!expected) throw new Error(`${fileName}.sha256 is not a SHA-256 checksum file.`);
  if (listed && listed !== fileName) throw new Error(`${fileName}.sha256 is for another file: ${listed}.`);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected.toLowerCase()) {
    throw new Error(`Checksum mismatch for ${fileName}: the release says ${expected.toLowerCase()}, the download is ${actual}. Nothing was changed.`);
  }
  return actual;
}

/**
 * Makes release notes safe to quote in another repository. There, "Closes #5"
 * would close that repository's issue 5 and "@name" would notify someone.
 */
export function quoteNotes(text) {
  const plain = text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)[^\s)\]]*/gi, "$1 issue $2")
    .replace(/([\w.-]+\/[\w.-]+)#(\d+)/g, "$1 issue $2")
    .replace(/#(\d+)\b/g, "issue $1")
    .replace(/\bGH-(\d+)/gi, "issue $1");
  // Text inside code spans already notifies no one.
  return plain.split(/(`+[^`]*`+)/).map((part, index) => index % 2 ? part
    : part.replace(/(^|[^\w`])@([a-z\d][\w./@-]*)/gi, "$1`@$2`")).join("").trim();
}

/**
 * Names the other packages whose locked version changed. A direct dependency
 * of the site is never this workflow's to change, so that is an error.
 */
export function otherLockChanges(before, after, manifest, name) {
  const direct = new Set(GROUPS.flatMap((group) => Object.keys(manifest[group] ?? {})));
  const own = `node_modules/${name}`;
  const changes = [];
  for (const path of new Set([...Object.keys(before.packages), ...Object.keys(after.packages)])) {
    if (path === "" || path === own || path.startsWith(`${own}/`)) continue;
    const [old, now] = [before.packages[path], after.packages[path]];
    if (old?.version === now?.version && old?.resolved === now?.resolved && old?.integrity === now?.integrity) continue;
    const dependency = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    if (path === `node_modules/${dependency}` && direct.has(dependency)) {
      throw new Error(`Updating ${name} would also change ${dependency}, which this repository installs itself. Update ${dependency} in its own pull request first.`);
    }
    changes.push(`${dependency} ${old?.version ?? "(new)"} → ${now?.version ?? "(removed)"}`);
  }
  return changes;
}

/** Fails when package.json changed anywhere except the package's own line. */
export function assertOnlyPackageChanged(before, after, name) {
  const strip = (manifest) => {
    const copy = structuredClone(manifest);
    for (const group of GROUPS) if (copy[group]) delete copy[group][name];
    return JSON.stringify(copy);
  };
  if (strip(before) !== strip(after)) throw new Error("npm changed more of package.json than the package's own line. Nothing was pushed.");
}

export const storyMarker = (name) => `<!-- gemsforge-package-update: ${name} -->`;

export function storyBody({ name, from, to, source, reference, branch, base }) {
  return `${storyMarker(name)}
## Story
As the owner, I want this repository on the latest \`${name}\`, so it gets each improvement once I approve it.

## Outcome
This repository runs \`${name}\` ${to}.

## Acceptance criteria
- [ ] \`${name}\` moves from ${from} to ${to}, and no other direct dependency changes.
- [ ] This repository's checks pass on the pull request.

## Notes
- **Opened by:** the shared package update workflow, from the ${source} release.
- **A newer release** updates this story and its pull request instead of adding another.
- **To skip this version:** close the pull request without merging. The next version opens a new one.

## Plan
_Added by the workflow. The sections above are the source of intent._

### Scope
- The package file in \`${VENDOR}/\`, and its lines in \`package.json\` and \`package-lock.json\`.

### Non-goals
- Any other dependency, a merge or a deploy.

### Acceptance criteria
The criteria above. None added.

### Verification
- [ ] The repository's checks pass on the pull request.
- [ ] A person tries the package's screens on staging after the merge.

### Risks
- The new version can change behavior. Read the changelog in the pull request first.

### Delivery checks
- [ ] Branch \`${branch}\`; the pull request targets \`${base}\`.
- [ ] The title starts with \`chore(deps): ${reference}\` and the body includes the closing line.

### Relationships
- Parent: none
- Blocked by: none
`;
}

export function pullRequestBody({ name, from, to, source, story, base, releases, fileName, checksum, changes }) {
  let notes = releases.map((release) => `### ${release.version}\n\n${quoteNotes(release.body ?? "") || "_No changelog in this release._"}`).join("\n\n");
  if (notes.length > NOTES_LIMIT) notes = `${notes.slice(0, NOTES_LIMIT)}\n\n_Changelog shortened. The release page has the rest._`;
  return `Closes #${story}

**What changed:** \`${name}\` ${from} → ${to}, from the [${source} release](${releases[0].html_url}).

**Files:** \`${VENDOR}/${fileName}\` replaces the older file; \`package.json\` and \`package-lock.json\` point to it.

**Checksum:** the file matches the release's published SHA-256, \`${checksum}\`.

**Other locked packages changed:** ${changes.length ? changes.map((change) => `\`${change}\``).join(", ") : "none"}.

**How it connects:** nothing merges or deploys by itself. A person approves this pull request into \`${base}\`. A newer release updates it; closing it without merging skips ${to}.

## Changelog

${notes}

Rules used: block none · role none · skills none · agent package update workflow
`;
}

const log = (message) => console.log(message);

function summary(text) {
  log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

function readSettings(env) {
  const settings = {
    name: env.PACKAGE ?? "",
    repo: env.GITHUB_REPOSITORY ?? "",
    source: env.SOURCE_REPOSITORY || "GemsForge/ui",
    base: env.BASE_BRANCH || "staging",
    milestone: env.MILESTONE || "",
    dryRun: env.DRY_RUN === "true",
    token: env.GH_TOKEN ?? "",
    api: (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, ""),
    server: (env.GITHUB_SERVER_URL || "https://github.com").replace(/\/$/, ""),
  };
  if (!/^@[a-z0-9-]+\/[a-z0-9-]+$/.test(settings.name)) throw new Error(`PACKAGE must look like @gemsforge/messenger (got "${settings.name}").`);
  for (const repo of [settings.repo, settings.source]) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Repository must look like owner/name (got "${repo}").`);
  }
  if (!/^[\w][\w./-]*$/.test(settings.base)) throw new Error(`Invalid base branch "${settings.base}".`);
  if (!settings.token) throw new Error("PROJECTS_TOKEN is missing. The built-in token can't be used: its pull requests start no checks.");
  return settings;
}

function client({ api, token }) {
  const request = async (path, { method = "GET", body, accept = "application/vnd.github+json" } = {}) => {
    const response = await fetch(path.startsWith("http") ? path : `${api}${path}`, {
      method,
      headers: {
        accept, authorization: `Bearer ${token}`,
        "user-agent": "gemsforge-package-update", "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`GitHub ${method} ${new URL(response.url).pathname} answered ${response.status}: ${detail}`);
    }
    return response;
  };
  const json = async (path, options) => (await request(path, options)).json();
  return {
    json,
    bytes: async (url) => Buffer.from(await (await request(url, { accept: "application/octet-stream" })).arrayBuffer()),
    all: async (path) => {
      const items = [];
      for (let page = 1; ; page++) {
        const batch = await json(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
        items.push(...batch);
        if (batch.length < 100) return items;
      }
    },
  };
}

/** Git in one folder. The token travels in the environment, never in arguments or .git/config. */
function gitIn(cwd, { server, token }) {
  const env = {
    ...process.env,
    GH_TOKEN: "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${server}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
  // Lock files can pass Node's 1 MB output default.
  const options = { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 };
  return (...args) => execFileSync("git", args, options).trim();
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Downloads the package file, checks it against the published checksum and its own name and version. */
async function downloadPackage(github, release, name) {
  const fileName = `${packageSlug(name)}-${release.version}.tgz`;
  const asset = (wanted) => {
    const found = release.assets.find((item) => item.name === wanted);
    if (!found) throw new Error(`Release ${release.tag_name} has no ${wanted}.`);
    return github.bytes(found.url);
  };
  const [bytes, checksumText] = [await asset(fileName), (await asset(`${fileName}.sha256`)).toString("utf8")];
  const checksum = verifyChecksum(bytes, checksumText, fileName);
  const inside = JSON.parse(execFileSync("tar", ["-xzOf", "-", "package/package.json"], { input: bytes, encoding: "utf8" }));
  if (inside.name !== name || inside.version !== release.version) {
    throw new Error(`${fileName} holds ${inside.name}@${inside.version}, expected ${name}@${release.version}.`);
  }
  return { bytes, fileName, checksum };
}

/** Puts the package file in the working copy and points package.json and the lock file at it. */
function installPackage(work, name, from, file) {
  const paths = { manifest: join(work, "package.json"), lock: join(work, "package-lock.json") };
  if (!existsSync(paths.lock)) throw new Error("package-lock.json is missing. This workflow supports npm only.");
  const before = { manifest: readJson(paths.manifest), lock: readJson(paths.lock) };
  mkdirSync(join(work, VENDOR), { recursive: true });
  rmSync(join(work, VENDOR, `${packageSlug(name)}-${from}.tgz`), { force: true });
  writeFileSync(join(work, VENDOR, file.fileName), file.bytes);

  // Edit the one line ourselves, so npm keeps the dependency group it is in.
  const group = GROUPS.find((key) => before.manifest[key]?.[name]);
  const edited = structuredClone(before.manifest);
  edited[group][name] = `file:${VENDOR}/${file.fileName}`;
  const text = readFileSync(paths.manifest, "utf8");
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? "  ";
  writeFileSync(paths.manifest, JSON.stringify(edited, null, indent) + (text.endsWith("\n") ? "\n" : ""));

  // Only the lock file is resolved: nothing is installed and no script runs.
  // npm gets no token.
  const { GH_TOKEN, ...env } = process.env;
  try {
    execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: work, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`npm could not resolve ${name}:\n${String(error.stderr).slice(-2000)}`);
  }
  const after = { manifest: readJson(paths.manifest), lock: readJson(paths.lock) };
  assertOnlyPackageChanged(before.manifest, after.manifest, name);
  const locked = after.lock.packages[`node_modules/${name}`];
  const integrity = `sha512-${createHash("sha512").update(file.bytes).digest("base64")}`;
  if (locked?.integrity !== integrity) throw new Error(`package-lock.json does not hold the checked file for ${name}.`);
  return otherLockChanges(before.lock, after.lock, before.manifest, name);
}

async function main() {
  const settings = readSettings(process.env);
  const { name, repo, source, base, dryRun } = settings;
  const github = client(settings);
  const git = gitIn(process.cwd(), settings);

  // Full refs, so a tag with the same name can't be fetched instead.
  const fetchBranch = (branch) => {
    git("fetch", "--no-tags", "--depth=1", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    return git("rev-parse", `refs/remotes/origin/${branch}^{commit}`);
  };
  const versionAt = (commit) => installedVersion(JSON.parse(git("show", `${commit}:package.json`)), name);

  const baseCommit = fetchBranch(base);
  const from = versionAt(baseCommit);
  const releases = packageReleases(await github.all(`/repos/${source}/releases`), name);
  const latest = releases[0];
  if (!latest || compareVersions(latest.version, from) <= 0) {
    summary(`**No new version.** \`${base}\` has \`${name}\` ${from}; the latest release is ${latest?.version ?? "none"}.`);
    return;
  }

  // Only branches in this repository count: anyone can name a fork's branch.
  const branchPattern = new RegExp(`^chore/(?:[A-Z]{4,5}-)?([1-9]\\d*)-update-${packageSlug(name)}$`);
  const pulls = (await github.all(`/repos/${repo}/pulls?state=all`))
    .filter((pull) => pull.head.repo?.full_name?.toLowerCase() === repo.toLowerCase() && branchPattern.test(pull.head.ref));
  const open = pulls.find((pull) => pull.state === "open");
  const titleEnd = `update ${name} to ${latest.version}`;
  const declined = pulls.find((pull) => pull.state === "closed" && !pull.merged_at && pull.title.endsWith(titleEnd));
  if (!open && declined) {
    summary(`**Skipped.** ${name} ${latest.version} was closed without merging in [pull request ${declined.number}](${declined.html_url}). Reopen it to take this version.`);
    return;
  }

  // An open pull request that is already right is left exactly as it is.
  if (open) {
    const ahead = compareVersions(versionAt(fetchBranch(open.head.ref)), latest.version);
    if (ahead > 0 || (ahead === 0 && open.title.endsWith(titleEnd))) {
      summary(`**Already open.** [Pull request ${open.number}](${open.html_url}) has ${name} ${latest.version}.`);
      return;
    }
  }

  // A story left open by a run that stopped early is reused, not duplicated.
  const user = await github.json("/user");
  let story = open && Number(branchPattern.exec(open.head.ref)[1]);
  if (!story) {
    const merged = new Set(pulls.filter((pull) => pull.merged_at).map((pull) => Number(branchPattern.exec(pull.head.ref)[1])));
    story = (await github.all(`/repos/${repo}/issues?state=open&creator=${encodeURIComponent(user.login)}`))
      .find((issue) => !issue.pull_request && issue.body?.includes(storyMarker(name)) && !merged.has(issue.number))?.number;
  }

  const key = repoKey(repo);
  const refer = (number) => key ? `${key}-${number}` : `#${number}`;
  const branchFor = (number) => open?.head.ref ?? `chore/${key ? `${key}-` : ""}${number}-update-${packageSlug(name)}`;
  const titleFor = (number) => `chore(deps): ${refer(number)} ${titleEnd}`;

  // Build and check everything before the first write to GitHub.
  const file = await downloadPackage(github, latest, name);
  const branchExists = story && git("ls-remote", "origin", `refs/heads/${branchFor(story)}`) !== "";
  const start = branchExists ? fetchBranch(branchFor(story)) : baseCommit;
  const temp = mkdtempSync(join(tmpdir(), "package-update-"));
  const work = join(temp, "work");
  try {
    git("worktree", "add", "--detach", work, start);
    const inWork = gitIn(work, settings);
    const current = versionAt(start);
    const behind = compareVersions(current, latest.version) < 0;
    let changes;
    if (behind) {
      changes = installPackage(work, name, current, file);
      inWork("add", "--all", "--force", "--", VENDOR, "package.json", "package-lock.json");
    }
    // The pull request describes the whole step from the base branch.
    const lockAt = (commit) => JSON.parse(git("show", `${commit}:package-lock.json`));
    if (branchExists) {
      changes = otherLockChanges(lockAt(baseCommit), readJson(join(work, "package-lock.json")), {}, name);
    }

    const describe = (number) => ({
      name, from, to: latest.version, source, story: number, base, reference: refer(number), branch: branchFor(number),
      releases: releases.filter((release) => compareVersions(release.version, from) > 0),
      fileName: file.fileName, checksum: file.checksum, changes,
    });

    if (dryRun) {
      const number = story ?? "<story>";
      summary([
        `**Dry run. Nothing was written to GitHub.** This run would ${open ? `update pull request ${open.number}` : "open one story and one pull request"}.`,
        "", `- **Title:** \`${titleFor(number)}\``, `- **Branch:** \`${branchFor(number)}\` into \`${base}\``,
        "", "```text", behind ? inWork("diff", "--cached", "--stat") : "The branch already has this version.", "```",
        "", "<details><summary>Pull request body</summary>", "", pullRequestBody(describe(number)), "</details>",
      ].join("\n"));
      return;
    }

    if (!story) {
      const labels = ["chore", "deps"];
      let milestone;
      if (settings.milestone) {
        milestone = (await github.all(`/repos/${repo}/milestones?state=open`)).find((item) => item.title === settings.milestone)?.number;
        if (!milestone) throw new Error(`No open milestone is named "${settings.milestone}".`);
      }
      story = (await github.json(`/repos/${repo}/issues`, {
        method: "POST",
        body: { title: `chore(deps): ${titleEnd}`, body: storyMarker(name), labels, assignees: [user.login], milestone },
      })).number;
    }
    const title = titleFor(story);
    const branch = branchFor(story);
    await github.json(`/repos/${repo}/issues/${story}`, { method: "PATCH", body: { title, body: storyBody(describe(story)) } });

    if (behind) {
      inWork("-c", `user.name=${user.name || user.login}`, "-c", `user.email=${user.id}+${user.login}@users.noreply.github.com`,
        "-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", title);
      inWork("push", "origin", `HEAD:refs/heads/${branch}`);
    }

    const body = pullRequestBody(describe(story));
    if (open) {
      await github.json(`/repos/${repo}/pulls/${open.number}`, { method: "PATCH", body: { title, body } });
      summary(`**Updated** [pull request ${open.number}](${open.html_url}) to ${name} ${latest.version}.`);
      return;
    }
    const pull = await github.json(`/repos/${repo}/pulls`, { method: "POST", body: { title, body, head: branch, base, draft: false } });
    summary(`**Opened** [pull request ${pull.number}](${pull.html_url}) for ${name} ${latest.version}.`);
  } finally {
    try { git("worktree", "remove", "--force", work); } catch { /* It was never added. */ }
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    // A workflow command must stay on one line; %0A is a line break inside it.
    const message = String(error.message).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    console.log(process.env.GITHUB_ACTIONS ? `::error::${message}` : `Package update: ${error.message}`);
    process.exitCode = 1;
  });
}
