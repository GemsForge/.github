// Run with: node --test scripts/package-update/package-update.test.mjs
// Runs the real script against a local GitHub API stand-in and a local Git
// remote. No GitHub credentials or network access are used.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateSubject } from "../commit-policy.mjs";
import {
  assertOnlyPackageChanged, compareVersions, installedVersion, otherLockChanges, packageReleases, quoteNotes, verifyChecksum,
} from "./package-update.mjs";

const script = fileURLToPath(new URL("./package-update.mjs", import.meta.url));
const NAME = "@gemsforge/messenger";
const REPO = "GemsForge/professional-portfolio"; // Has the key PORT; nothing is sent there.
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function pack(folder, name, version) {
  const source = mkdtempSync(join(folder, "pack-"));
  writeFileSync(join(source, "package.json"), json({ name, version }));
  const file = execFileSync("npm", ["pack", "--silent", "--ignore-scripts"], { cwd: source, encoding: "utf8" }).trim();
  return { file, bytes: readFileSync(join(source, file)) };
}

/** A site on messenger 0.1.0, its Git remote, and a GitHub API stand-in. */
async function site(t, { license = "UNLICENSED" } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "package-update-test-"));
  const remote = join(folder, "remote.git");
  const checkout = join(folder, "site");
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  mkdirSync(join(checkout, "vendor/gemsforge"), { recursive: true });
  for (const [name, version] of [[NAME, "0.1.0"], ["@gemsforge/tokens", "0.5.0"]]) {
    const { file, bytes } = pack(folder, name, version);
    writeFileSync(join(checkout, "vendor/gemsforge", file), bytes);
  }
  writeFileSync(join(checkout, "package.json"), json({
    name: "site", version: "1.0.0", private: true, license,
    dependencies: {
      [NAME]: "file:vendor/gemsforge/gemsforge-messenger-0.1.0.tgz",
      "@gemsforge/tokens": "file:vendor/gemsforge/gemsforge-tokens-0.5.0.tgz",
    },
  }));
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: checkout, stdio: "pipe" });
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git("init", "-q", "-b", "staging");
  git("add", "-A");
  git("commit", "-qm", "site");
  git("remote", "add", "origin", remote);
  git("push", "-q", "origin", "staging");

  const state = { releases: [], issues: [], pulls: [], assets: new Map(), writes: [], next: 512, failPullCreate: false };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const send = (value, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (request.method !== "GET") state.writes.push({ route: `${request.method} ${url.pathname}`, body });
    if (state.assets.has(url.pathname)) { response.writeHead(200); response.end(state.assets.get(url.pathname)); return; }
    const route = `${request.method} ${url.pathname.replace(`/repos/${REPO}`, "")}`;
    const item = (list) => list.find(({ number }) => number === Number(url.pathname.split("/").at(-1)));
    if (route === "GET /user") return send({ login: "GemsForge", name: "Gem Code", id: 1 });
    if (route === "GET /repos/GemsForge/ui/releases") return send(state.releases);
    if (route === "GET /pulls") return send(state.pulls);
    if (route === "GET /issues") return send(state.issues.filter((issue) => issue.state === "open"));
    if (route === "GET /milestones") return send([{ number: 7, title: "Shared messenger" }]);
    if (route === "POST /issues") {
      const issue = { number: state.next++, state: "open", ...body };
      state.issues.push(issue);
      return send(issue, 201);
    }
    if (route.startsWith("PATCH /issues/")) return send(Object.assign(item(state.issues), body));
    if (route === "POST /pulls") {
      if (state.failPullCreate) return send({ message: "Server error" }, 500);
      const number = state.next++;
      const pull = { number, state: "open", merged_at: null, html_url: `https://github.com/${REPO}/pull/${number}`,
        ...body, head: { ref: body.head, repo: { full_name: REPO } } };
      state.pulls.push(pull);
      return send(pull, 201);
    }
    if (route.startsWith("PATCH /pulls/")) return send(Object.assign(item(state.pulls), body));
    return send({ message: `Unexpected ${route}` }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.close(); rmSync(folder, { recursive: true, force: true }); });

  const release = (version, { notes = `Notes for ${version}.`, name = NAME, contents = version, checksum, ...extra } = {}) => {
    const { bytes } = pack(folder, name, contents);
    const file = `${name.slice(1).replace("/", "-")}-${version}.tgz`;
    state.assets.set(`/assets/${file}`, bytes);
    state.assets.set(`/assets/${file}.sha256`, checksum ?? `${sha256(bytes)}  ${file}\n`);
    state.releases.unshift({
      tag_name: `${name}@${version}`, body: notes, draft: false, prerelease: false,
      html_url: `https://github.com/GemsForge/ui/releases/${version}`,
      assets: [file, `${file}.sha256`].map((asset) => ({ name: asset, url: `${api}/assets/${asset}` })), ...extra,
    });
  };
  release("0.1.0");

  const run = (settings = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      cwd: checkout,
      env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_STEP_SUMMARY: "", GITHUB_API_URL: api, GITHUB_REPOSITORY: REPO,
        GH_TOKEN: "synthetic-token", PACKAGE: NAME, ...settings },
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => resolve({ code, output }));
  });
  const onRemote = (ref, path) => execFileSync("git", ["show", `${ref}:${path}`], { cwd: remote, encoding: "utf8", maxBuffer: 1e8 });
  const remoteGit = (...args) => execFileSync("git", args, { cwd: remote, encoding: "utf8" }).trim();
  return { state, release, run, onRemote, remoteGit, git };
}

const branch = "chore/PORT-512-update-gemsforge-messenger";

// Each test has its own site, remote and server, so they can run side by side.
describe("the script, end to end", { concurrency: 4 }, () => {
  test("a newer release opens one story and one ready pull request into staging", async (t) => {
    const { state, release, run, onRemote, remoteGit } = await site(t);
    release("0.2.0", { notes: "- Adds replies. Closes #5" });
    const before = remoteGit("rev-parse", "staging");
    const { code, output } = await run({ MILESTONE: "Shared messenger" });
    assert.equal(code, 0, output);

    assert.equal(state.issues.length, 1);
    assert.equal(state.pulls.length, 1);
    const [issue] = state.issues, [pull] = state.pulls;
    assert.equal(pull.title, "chore(deps): PORT-512 update @gemsforge/messenger to 0.2.0");
    assert.equal(issue.title, pull.title);
    assert.deepEqual(validateSubject(pull.title, undefined, { repo: REPO }), []);
    assert.deepEqual([issue.labels, issue.assignees, issue.milestone], [["chore", "deps"], ["GemsForge"], 7]);
    assert.match(issue.body, /## Plan/);
    assert.deepEqual([pull.base, pull.draft, pull.head.ref], ["staging", false, branch]);
    assert.match(pull.body, /^Closes #512\n/);
    assert.match(pull.body, /0\.1\.0 → 0\.2\.0/);
    assert.match(pull.body, /Adds replies\. Closes issue 5/);
    assert.match(pull.body, /Other locked packages changed:\*\* none/);

    // Only the package's file and lines change, and staging itself doesn't move.
    assert.equal(remoteGit("rev-parse", "staging"), before);
    assert.deepEqual(remoteGit("diff", "--no-renames", "--name-only", "staging", branch).split("\n"), [
      "package-lock.json", "package.json",
      "vendor/gemsforge/gemsforge-messenger-0.1.0.tgz", "vendor/gemsforge/gemsforge-messenger-0.2.0.tgz",
    ]);
    const dependencies = JSON.parse(onRemote(branch, "package.json")).dependencies;
    assert.deepEqual(dependencies, {
      [NAME]: "file:vendor/gemsforge/gemsforge-messenger-0.2.0.tgz",
      "@gemsforge/tokens": "file:vendor/gemsforge/gemsforge-tokens-0.5.0.tgz",
    });
    assert.equal(remoteGit("log", "-1", "--format=%s|%an", branch), `${pull.title}|Gem Code`);

    // Nothing but the story, the branch and the pull request is written.
    assert.deepEqual(state.writes.map(({ route }) => route.replace(`/repos/${REPO}`, "")), ["POST /issues", "PATCH /issues/512", "POST /pulls"]);
    assert.doesNotMatch(output, /synthetic-token/);
  });

  test("no newer version writes nothing", async (t) => {
    const { state, release, run } = await site(t);
    release("0.3.0", { prerelease: true });
    release("0.4.0", { draft: true });
    release("0.9.0", { name: "@gemsforge/tokens" });
    const { code, output } = await run();
    assert.equal(code, 0, output);
    assert.match(output, /No new version/);
    assert.deepEqual(state.writes, []);
  });

  test("a wrong checksum stops before anything is written", async (t) => {
    const { state, release, run, remoteGit } = await site(t);
    release("0.2.0", { checksum: `${"0".repeat(64)}  gemsforge-messenger-0.2.0.tgz\n` });
    const { code, output } = await run();
    assert.equal(code, 1);
    assert.match(output, /Checksum mismatch/);
    assert.deepEqual(state.writes, []);
    assert.equal(remoteGit("branch", "--list", "chore/*"), "");
  });

  test("a release without a checksum, or holding another version, is refused", async (t) => {
    const { state, release, run } = await site(t);
    release("0.2.0");
    state.releases[0].assets.pop();
    let result = await run();
    assert.equal(result.code, 1);
    assert.match(result.output, /has no gemsforge-messenger-0\.2\.0\.tgz\.sha256/);
    release("0.3.0", { contents: "0.2.9" });
    result = await run();
    assert.equal(result.code, 1);
    assert.match(result.output, /holds @gemsforge\/messenger@0\.2\.9/);
    assert.deepEqual(state.writes, []);
  });

  test("an open pull request with the latest version is left alone", async (t) => {
    const { state, release, run } = await site(t);
    release("0.2.0");
    await run();
    state.writes.length = 0;
    const { code, output } = await run();
    assert.equal(code, 0, output);
    assert.match(output, /Already open/);
    assert.deepEqual(state.writes, []);
  });

  test("a newer release updates the open pull request without a force-push", async (t) => {
    const { state, release, run, onRemote, remoteGit } = await site(t, { license: "x".repeat(1_100_000) }); // Lock files over 1 MB must work too.
    release("0.2.0");
    await run();
    const first = remoteGit("rev-parse", branch);
    release("0.3.0");
    const { code, output } = await run();
    assert.equal(code, 0, output);
    assert.deepEqual([state.issues.length, state.pulls.length], [1, 1]);
    assert.equal(state.pulls[0].title, "chore(deps): PORT-512 update @gemsforge/messenger to 0.3.0");
    assert.equal(state.issues[0].title, state.pulls[0].title);
    // The body covers the whole step from staging, with both changelogs.
    assert.match(state.pulls[0].body, /0\.1\.0 → 0\.3\.0/);
    assert.match(state.pulls[0].body, /Notes for 0\.3\.0\.[\s\S]*Notes for 0\.2\.0\./);
    assert.equal(remoteGit("rev-parse", `${branch}^`), first);
    assert.match(onRemote(branch, "package.json"), /gemsforge-messenger-0\.3\.0\.tgz/);
    assert.deepEqual(remoteGit("ls-tree", "--name-only", `${branch}:vendor/gemsforge`).split("\n"),
      ["gemsforge-messenger-0.3.0.tgz", "gemsforge-tokens-0.5.0.tgz"]);
  });

  test("a version closed without merging is skipped until the next one", async (t) => {
    const { state, release, run } = await site(t);
    release("0.2.0");
    await run();
    state.pulls[0].state = "closed";
    state.issues[0].state = "closed";
    state.writes.length = 0;
    const skipped = await run();
    assert.match(skipped.output, /Skipped/);
    assert.deepEqual(state.writes, []);
    release("0.3.0");
    const { code, output } = await run();
    assert.equal(code, 0, output);
    assert.equal(state.pulls.filter((pull) => pull.state === "open").length, 1);
  });

  test("a run that stopped before the pull request is finished by the next run", async (t) => {
    const { state, release, run } = await site(t);
    release("0.2.0");
    state.failPullCreate = true;
    assert.equal((await run()).code, 1);
    state.failPullCreate = false;
    const { code, output } = await run();
    assert.equal(code, 0, output);
    assert.deepEqual([state.issues.length, state.pulls.length], [1, 1]);
    assert.match(state.pulls[0].body, /^Closes #512\n/);
  });

  test("a pull request from a fork is never treated as ours", async (t) => {
    const { state, release, run } = await site(t);
    release("0.2.0");
    state.pulls.push({ number: 9, state: "open", title: "x", merged_at: null, head: { ref: branch, repo: { full_name: "someone/fork" } } });
    const { code, output } = await run();
    assert.equal(code, 0, output);
    assert.equal(state.pulls.length, 2);
  });

  test("a dry run shows the pull request and writes nothing", async (t) => {
    const { state, release, run, remoteGit, git } = await site(t);
    release("0.2.0");
    const { code, output } = await run({ DRY_RUN: "true" });
    assert.equal(code, 0, output);
    assert.match(output, /chore\(deps\): PORT-<story> update @gemsforge\/messenger to 0\.2\.0/);
    assert.match(output, /package-lock\.json/);
    assert.deepEqual(state.writes, []);
    assert.equal(remoteGit("branch", "--list", "chore/*"), "");
    assert.equal(git("status", "--porcelain"), "");
  });

  test("a missing token or package stops with the reason", async (t) => {
    const { run } = await site(t);
    assert.match((await run({ GH_TOKEN: "" })).output, /PROJECTS_TOKEN is missing/);
    assert.match((await run({ PACKAGE: "@gemsforge/other" })).output, /is not in package\.json/);
  });
});

test("versions compare by number, and only stable releases of the package count", () => {
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  const release = (tag_name) => ({ tag_name, draft: false, prerelease: false });
  assert.deepEqual(packageReleases(["@gemsforge/ui@0.9.0", "@gemsforge/ui@0.10.0", "@gemsforge/ui@1.0.0-beta.1", "@gemsforge/ui-tamagui@2.0.0", "v3.0.0"].map(release), "@gemsforge/ui")
    .map(({ version }) => version), ["0.10.0", "0.9.0"]);
});

test("a package installed from anywhere but the vendor folder is refused", () => {
  assert.equal(installedVersion({ devDependencies: { [NAME]: "file:./vendor/gemsforge/gemsforge-messenger-1.2.3.tgz" } }, NAME), "1.2.3");
  assert.throws(() => installedVersion({ dependencies: { [NAME]: "^1.2.3" } }, NAME), /expected file:vendor/);
});

test("a checksum file must be SHA-256 and name the same file", () => {
  const bytes = Buffer.from("x");
  assert.equal(verifyChecksum(bytes, sha256(bytes), "a.tgz"), sha256(bytes));
  assert.throws(() => verifyChecksum(bytes, `${sha256(bytes)}  b.tgz`, "a.tgz"), /another file/);
  assert.throws(() => verifyChecksum(bytes, "not a checksum", "a.tgz"), /not a SHA-256/);
});

test("quoted release notes can't close issues, notify people or hide text", () => {
  assert.equal(quoteNotes("Fixes #12, closes GemsForge/ui#5 and https://github.com/GemsForge/ui/issues/6#top"),
    "Fixes issue 12, closes GemsForge/ui issue 5 and GemsForge/ui issue 6");
  assert.equal(quoteNotes("Thanks @someone, see `@gemsforge/ui` and @gemsforge/tokens@0.7.0<!-- hidden -->"),
    "Thanks `@someone`, see `@gemsforge/ui` and `@gemsforge/tokens@0.7.0`");
  assert.equal(quoteNotes("Color #365e3c"), "Color #365e3c");
});

test("a change to another direct dependency stops the update; an indirect one is listed", () => {
  const lock = (versions) => ({ packages: Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }])) });
  const manifest = { dependencies: { [NAME]: "file:x", react: "19.0.0" } };
  assert.throws(() => otherLockChanges(lock({ react: "19.0.0" }), lock({ react: "19.1.0" }), manifest, NAME), /would also change react/);
  assert.deepEqual(otherLockChanges(lock({ [NAME]: "0.1.0" }), lock({ [NAME]: "0.2.0", helper: "1.0.0" }), manifest, NAME), ["helper (new) → 1.0.0"]);
  assert.throws(() => assertOnlyPackageChanged(manifest, { dependencies: { [NAME]: "file:y", react: "19.1.0" } }, NAME), /changed more of package\.json/);
});
