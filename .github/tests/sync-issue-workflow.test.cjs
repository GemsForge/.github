// Run with: node --test .github/tests/sync-issue-workflow.test.cjs
// Executes the workflow's actual inline JavaScript against an in-memory API.
// No GitHub credentials or network access are used.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const workflow = fs.readFileSync(
  process.env.WORKFLOW_PATH || path.join(__dirname, "../workflows/sync-issue-metadata.yml"),
  "utf8",
);
const source = workflow.split("          script: |\n")[1]
  .split("\n").map((line) => line.startsWith("            ") ? line.slice(12) : line).join("\n");
const execute = new AsyncFunction("github", "context", "core", "process", "fetch", source);
function fixture() {
  const issues = new Map([168, 169, 170, 171, 172].map((number) => [
    number, { id: number * 10, node_id: "I" + number, number, state: "open",
      labels: [{ name: "testing" }], assignees: [{ login: "GemsForge" }],
      milestone: { number: 3, title: "UI" } },
  ]));
  const writes = [], notices = [], parents = new Map(), dependencies = new Map();
  let projects = [], statusWrites = 0, failures = 0, viewerLookups = 0;
  const ownerLookups = [], projectIds = [];
  const openPulls = [], branches = [], statuses = [], reviews = new Map();
  const options = ["Backlog", "Ready", "In progress", "In review", "Approved", "Done"].map((name) => ({id: name, name}));
  const request = async (route, args) => {
    if (route.startsWith("GET ") && route.endsWith("/parent")) {
      const parent = parents.get(args.issue_number);
      if (!parent) throw Object.assign(new Error("No parent"), { status: 404 });
      return { data: issues.get(parent) };
    }
    if (route.endsWith("/sub_issues")) {
      writes.push({ route, args });
      parents.set(args.sub_issue_id / 10, args.issue_number);
      return { data: {} };
    }
    if (route.endsWith("/dependencies/blocked_by") && route.startsWith("POST ")) {
      writes.push({ route, args });
      dependencies.set(args.issue_number, [
        ...(dependencies.get(args.issue_number) || []), issues.get(args.issue_id / 10),
      ]);
      return { data: {} };
    }
    throw new Error("Unexpected request: " + route);
  };
  const pr = { number: 169, node_id: "PR169", head: { ref: "chore/170-example" },
    body: "Closes #170", state: "open", base: { ref: "main" }, merged: false, assignees: [{ login: "OldDeveloper" }] };
  const github = {
    request,
    paginate: async (route, args) => {
      if (route === github.rest.pulls.list) return openPulls;
      if (route === github.rest.repos.listBranches) return branches;
      if (route === github.rest.pulls.listReviews) return [...(reviews.get(args.pull_number) || [])];
      return dependencies.get(args.issue_number) || [];
    },
    rest: {
      pulls: { list: () => {}, listReviews: () => {}, get: async () => ({ data: pr }) },
      repos: { listBranches: () => {} },
      issues: {
        get: async ({ issue_number }) => {
          if (!issues.has(issue_number)) throw Object.assign(new Error("Missing target"), { status: 404 });
          return { data: issues.get(issue_number) };
        },
        ...Object.fromEntries(["setLabels", "removeAssignees", "addAssignees", "update"]
          .map((method) => [method, async (args) => { writes.push({ method, args }); if (args.state) issues.get(args.issue_number).state = args.state; }])),
      },
    },
  };
  const fetch = async (_url, init) => {
    assert.equal(init.headers.authorization, "Bearer fake-project-token");
    const { query, variables } = JSON.parse(init.body);
    let data;
    if (query.includes("repositoryOwner")) {
      ownerLookups.push(variables);
      const owners = {
        "GemsForge-LLC": { __typename: "Organization", projects: { 5: { id: "ORG5", number: 5, title: "Capital Tax Pros v1" } } },
        GemsForge: { __typename: "User", projects: { 7: { id: "P7", number: 7, title: "Dev Wiki" } } },
      };
      const owner = owners[variables.login];
      if (owner && !owner.projects[variables.number]) {
        return { ok: true, text: async () => JSON.stringify({ data: { repositoryOwner: null },
          errors: [{ message: `Could not resolve to a ProjectV2 with the number ${variables.number}.` }] }) };
      }
      data = { repositoryOwner: owner
        ? { __typename: owner.__typename, projectV2: owner.projects[variables.number] }
        : null };
    } else if (query.includes("viewer")) {
      viewerLookups++;
      data = { viewer: { login: "GemsForge", projectsV2: { nodes: [
        { id: "P7", number: 7, title: "Dev Wiki", public: false },
      ] } } };
    } else if (query.includes("fields(first")) {
      projectIds.push(variables.projectId);
      data = { node: { fields: { nodes: [{id: "F", name: "Status", options}] } } };
    } else if (query.includes("items(first")) {
      // Pages of 100, like GitHub; the cursor is the next start index.
      projectIds.push(variables.projectId);
      const start = Number(variables.cursor || 0);
      const nodes = projects.slice(start, start + 100);
      const next = start + nodes.length;
      data = { node: { items: { nodes, pageInfo: {
        hasNextPage: next < projects.length, endCursor: String(next),
      } } } };
    } else if (query.includes("addProjectV2ItemById")) {
      const content = variables.contentId.startsWith("PR")
        ? { __typename: "PullRequest", number: 169 }
        : { __typename: "Issue", number: Number(variables.contentId.slice(1)) };
      projectIds.push(variables.projectId);
      if (projects.some((candidate) => candidate.content?.__typename === content.__typename &&
        candidate.content.number === content.number)) {
        return { ok: true, text: async () => JSON.stringify({
          errors: [{ message: "Content already exists in this project" }] }) };
      }
      const item = { id: "ITEM" + variables.contentId, content: {
        ...content, repository: { nameWithOwner: "GemsForge/dev-wiki-api" },
      }, fieldValues: { nodes: [] } };
      projects.push(item);
      data = { addProjectV2ItemById: { item } };
    } else if (query.includes("updateProjectV2ItemFieldValue")) {
      statusWrites++;
      projectIds.push(variables.projectId);
      statuses.push({ itemId: variables.itemId, status: variables.optionId });
      const item = projects.find((candidate) => candidate.id === variables.itemId);
      if (item) item.fieldValues = {nodes: [{
        field: {id: "F", name: "Status"}, optionId: variables.optionId,
      }]};
      data = { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.itemId } } };
    } else throw new Error("Unexpected GraphQL request");
    return { ok: true, text: async () => JSON.stringify({ data }) };
  };
  const run = (env = {}, payload = {}) => execute(
    github, { repo: { owner: "GemsForge", repo: "dev-wiki-api" }, payload: { repository: { default_branch: "main" }, ...payload },
      eventName: payload.ref_type ? "create" : payload.review ? "pull_request_review" :
        payload.pull_request ? "pull_request" : payload.issue ? "issues" : "workflow_dispatch" },
    { notice: (message) => notices.push(message), setFailed: (message) => {
      failures++; throw new Error(message);
    } },
    { env: { PROJECTS_TOKEN: "fake-project-token", PROJECT_NUMBER: "7", ...env } }, fetch,
  );
  return { run, github, writes, notices, parents, dependencies, issues, projects, pr,
    openPulls, branches, statuses, options, reviews,
    statusWrites: () => statusWrites, failures: () => failures,
    ownerLookups, projectIds, viewerLookups: () => viewerLookups };
}
test("creates native parent and both dependency directions once, without a PR", async () => {
  const f = fixture();
  const inputs = { ISSUE_NUMBER: "170", PARENT_ISSUE: "168",
    BLOCKED_BY: "171,171", BLOCKING: "172" };
  await f.run(inputs);
  assert.equal(f.parents.get(170), 168);
  assert.equal(f.dependencies.get(170)[0].number, 171);
  assert.equal(f.dependencies.get(172)[0].number, 170);
  assert.equal(f.projects.length, 1);
  assert.equal(f.writes.length, 3);
  await f.run(inputs);
  assert.equal(f.writes.length, 3, "repeat must not duplicate relationships");
  assert.equal(f.projects.length, 1, "repeat must not duplicate project items");
});
test("preserves an existing parent and dependencies when inputs are blank", async () => {
  const f = fixture(); f.parents.set(170, 168);
  f.dependencies.set(170, [f.issues.get(171)]);
  await f.run({ ISSUE_NUMBER: "170" });
  assert.equal(f.writes.length, 0);
  assert.equal(f.parents.get(170), 168);
  assert.equal(f.dependencies.get(170).length, 1);
});
test("refuses to reparent and makes no relationship writes", async () => {
  const f = fixture(); f.parents.set(170, 172);
  await assert.rejects(f.run({ ISSUE_NUMBER: "170", PARENT_ISSUE: "168", BLOCKED_BY: "171" }),
    /already has parent/);
  assert.equal(f.writes.length, 0);
});
test("rejects malformed, self, contradictory and missing targets before mutations", async () => {
  for (const inputs of [
    { PARENT_ISSUE: "170" }, { BLOCKED_BY: "171,evil()" },
    { BLOCKED_BY: "171", BLOCKING: "171" }, { PARENT_ISSUE: "999" },
    { PARENT_ISSUE: "168,172" },
  ]) {
    const f = fixture();
    await assert.rejects(f.run({ ISSUE_NUMBER: "170", ...inputs }));
    assert.equal(f.writes.length, 0);
  }
});
test("issue opened events maintain project membership with no PR", async () => {
  const f = fixture();
  await f.run({}, { issue: { number: 170 } });
  assert.equal(f.projects.length, 1);
  assert.equal(f.writes.length, 0);
});
test("PR metadata sync puts both issue and PR in In review", async () => {
  const f = fixture();
  f.projects.push({ id: "I170", content: { __typename: "Issue", number: 170,
    repository: { nameWithOwner: "GemsForge/dev-wiki-api" } }, fieldValues: { nodes: [
      { __typename: "ProjectV2ItemFieldSingleSelectValue", field: { id: "F", name: "Status" },
        optionId: "in-progress" },
    ] } });
  await f.run({ PR_NUMBER: "169" });
  assert.deepEqual(f.writes.map((x) => x.method),
    ["setLabels", "removeAssignees", "addAssignees", "update"]);
  assert.equal(f.statusWrites(), 2);
  assert.deepEqual(f.statuses.map((value) => value.status), ["In review", "In review"]);
  assert.equal(f.projects.length, 2);
  assert.equal(f.failures(), 0);
});
test("explicit issue must match the PR working issue", async () => {
  const f = fixture();
  await assert.rejects(f.run({ PR_NUMBER: "169", ISSUE_NUMBER: "168" }), /must match/);
  assert.equal(f.writes.length, 0);
});

test("creating a numbered development branch moves the issue to In progress", async () => {
  const f = fixture();
  await f.run({}, { ref_type: "branch", ref: "fix/170-example" });
  assert.equal(f.statuses[0].status, "In progress");
});
test("a delayed branch event preserves In review when an open PR exists", async () => {
  const f = fixture(); f.openPulls.push(f.pr);
  await f.run({}, { ref_type: "branch", ref: "fix/170-example" });
  assert.equal(f.statuses[0].status, "In review");
});
test("draft PRs put issue and PR in In review without closing the issue", async () => {
  const f = fixture(); f.pr.draft = true;
  await f.run({ PR_NUMBER: "169" });
  assert.deepEqual(f.statuses.map((value) => value.status), ["In review", "In review"]);
  assert.equal(f.issues.get(170).state, "open");
});
test("a merged closing PR closes the issue on main and marks delivery", async () => {
  const f = fixture(); f.pr.merged = true; f.pr.state = "closed";
  f.pr.body = "CLOSES: #170";
  await f.run({ PR_NUMBER: "169" });
  assert.equal(f.issues.get(170).state, "closed");
  assert.deepEqual(f.statuses.map((value) => value.status), ["Done", "Done"]);
});
test("a closing PR merged into staging closes the issue when the default is master", async () => {
  const f = fixture(); Object.assign(f.pr, { merged: true, state: "closed", base: { ref: "staging" } });
  await f.run({ PR_NUMBER: "169" }, { repository: { default_branch: "master" } });
  assert.equal(f.issues.get(170).state, "closed");
  assert.deepEqual(f.statuses.map((value) => value.status), ["Done", "Done"]);
});
// Release PRs: base master/main while the default branch is staging.
const releaseRun = async (changes = {}) => {
  const f = fixture(), deleted = [];
  f.github.rest.git = { deleteRef: async ({ ref }) => { deleted.push(ref); } };
  Object.assign(f.pr, { merged: true, state: "closed", base: { ref: "master" } }, changes);
  f.pr.head = { ref: "chore/GHUB-170-release-2026-12-22",
    repo: { full_name: "GemsForge/dev-wiki-api" }, ...changes.head };
  await f.run({ PR_NUMBER: "169" }, { repository: { default_branch: "staging" } });
  return { ...f, deleted };
};
test("a merged release PR closes its release story and keeps its branch", async () => {
  for (const base of ["master", "main"]) {
    for (const ref of ["chore/GHUB-170-release-2026-12-22", "chore/170-release-2026-12-22"]) {
      const f = await releaseRun({ base: { ref: base }, head: { ref },
        body: "Closes #170\n\nShips #171. Fixes #172" });
      const closes = f.writes.filter((write) => write.args.state === "closed");
      assert.deepEqual(closes.map(({ args }) => [args.issue_number, args.state_reason]),
        [[170, "completed"]], base + " " + ref);
      assert.deepEqual(f.statuses.map((value) => value.status), ["Done", "Done"]);
      assert.deepEqual(f.deleted, []);
    }
  }
});
test("unmerged, unlinked and non-release PRs into master close nothing", async () => {
  for (const changes of [
    { merged: false },
    { body: "Release for #170" },
    { head: { ref: "fix/GHUB-170-hotfix" } },
    { head: { ref: "chore/GHUB-170-release-2026-13-22" } },
    { base: { ref: "release" } },
  ]) {
    const f = await releaseRun(changes);
    assert.equal(f.issues.get(170).state, "open", JSON.stringify(changes));
    assert.deepEqual(f.deleted, []);
  }
});
test("a story PR merged into the default branch still closes and deletes its branch", async () => {
  const f = await releaseRun({ base: { ref: "staging" }, head: { ref: "fix/GHUB-170-example" } });
  assert.equal(f.issues.get(170).state, "closed");
  assert.deepEqual(f.deleted, ["heads/fix/GHUB-170-example"]);
});
test("a closing reference on an unmerged PR does not close the issue", async () => {
  const f = fixture(); f.pr.state = "closed";
  await f.run({ PR_NUMBER: "169" });
  assert.equal(f.issues.get(170).state, "open");
  assert.equal(f.statuses[0].status, "In progress");
});
test("a merge to a nondefault branch or a plain mention cannot close the issue", async () => {
  for (const changes of [{ base: {ref: "release"} }, { body: "Related to #170" }]) {
    const f = fixture(); Object.assign(f.pr, { merged: true, state: "closed" }, changes);
    await f.run({ PR_NUMBER: "169" });
    assert.equal(f.issues.get(170).state, "open");
    assert.equal(f.statuses[0].status, "In progress");
    assert.equal(f.statuses[1].status, "Done");
  }
});
test("approved review moves an open PR from In review to Approved", async () => {
  const f = fixture();
  await f.run({}, { pull_request: f.pr, review: { state: "approved" } });
  assert.deepEqual(f.statuses.map((value) => value.status), ["Approved", "Approved"]);
});
// QA-PP comment verdicts (README, "QA verdict line"). Statuses are written for
// the issue then the PR, so the last entry is the PR's.
const qaReview = (id, body, extra = {}) => ({ id, state: "commented", body,
  author_association: "OWNER", commit_id: "head1", ...extra });
const lastStatus = (f) => f.statuses[f.statuses.length - 1].status;
test("a QA-PP comment approval moves the PR and its story to Approved", async () => {
  const f = fixture(); f.pr.head.sha = "head1";
  await f.run({}, { pull_request: f.pr,
    review: qaReview(1, "**QA-PP: Approved**\n\nEvery criterion maps to a test.") });
  assert.deepEqual(f.statuses.map((value) => value.status), ["Approved", "Approved"]);
});
test("a later QA-PP Changes requested verdict moves back to In review", async () => {
  const f = fixture(); f.pr.head.sha = "head1";
  f.reviews.set(169, [qaReview(1, "QA-PP: Approved")]);
  await f.run({}, { pull_request: f.pr, review: qaReview(2, "QA-PP: Changes requested\n- fix x") });
  assert.equal(lastStatus(f), "In review");
});
test("new commits void an approval on an older head", async () => {
  const f = fixture(); f.pr.head.sha = "head2";
  f.reviews.set(169, [qaReview(1, "QA-PP: Approved")]);
  await f.run({}, { pull_request: f.pr });
  assert.deepEqual(f.statuses.map((value) => value.status), ["In review", "In review"]);
});
test("other comment reviews and untrusted verdicts change nothing", async () => {
  for (const review of [
    qaReview(3, "Looks good, small nit below."),
    qaReview(4, "Nit first.\nQA-PP: Approved"),
    qaReview(5, "QA-PP: Approved", { author_association: "NONE" }),
  ]) {
    const f = fixture(); f.pr.head.sha = "head1";
    await f.run({}, { pull_request: f.pr, review });
    assert.equal(lastStatus(f), "In review", review.body);
  }
});
test("an edited PR or branch event keeps an existing approval", async () => {
  const f = fixture(); f.pr.head.sha = "head1";
  f.reviews.set(169, [qaReview(1, "QA-PP: Approved")]);
  f.openPulls.push(f.pr);
  await f.run({}, { pull_request: f.pr });
  assert.equal(lastStatus(f), "Approved");
  const g = fixture(); g.pr.head.sha = "head1";
  g.reviews.set(169, [{ id: 7, state: "APPROVED", commit_id: "head1" }]);
  g.openPulls.push(g.pr);
  await g.run({}, { ref_type: "branch", ref: "chore/170-example" });
  assert.equal(lastStatus(g), "Approved");
});
test("closing one PR keeps In review status when another related PR is open", async () => {
  const f = fixture(); f.pr.state = "closed";
  f.openPulls.push({ ...f.pr, number: 999, state: "open" });
  await f.run({ PR_NUMBER: "169" });
  assert.equal(f.statuses[0].status, "In review");
});
test("closed issues stay Done even when an old branch event arrives", async () => {
  const f = fixture(); f.issues.get(170).state = "closed";
  await f.run({}, { ref_type: "branch", ref: "fix/170-example" });
  assert.equal(f.statuses[0].status, "Done");
});
test("tags and unrelated branches are ignored without mutations", async () => {
  for (const payload of [
    { ref_type: "tag", ref: "fix/170-example" },
    { ref_type: "branch", ref: "main" },
  ]) {
    const f = fixture(); await f.run({}, payload);
    assert.equal(f.writes.length, 0); assert.equal(f.projects.length, 0);
  }
});
test("manual repair sees an existing development branch", async () => {
  const f = fixture(); f.branches.push({ name: "chore/170-example" });
  await f.run({ ISSUE_NUMBER: "170" });
  assert.equal(f.statuses[0].status, "In progress");
});
test("missing Status option fails clearly rather than creating a new taxonomy", async () => {
  const f = fixture(); f.options.splice(0);
  await assert.rejects(f.run({ ISSUE_NUMBER: "170" }), /Status option 'Backlog' is missing/);
  assert.equal(f.statusWrites(), 0);
});

test("skips optional Project synchronization when PROJECT_NUMBER is not configured", async () => {
  const f = fixture();
  await f.run({ PROJECT_NUMBER: "", PROJECTS_TOKEN: "" }, { issue: { number: 170 } });
  assert.equal(f.projects.length, 0);
  assert.equal(f.statusWrites(), 0);
});
test("finds an existing item past the first page of a large board", async () => {
  const f = fixture();
  for (let number = 1; number <= 149; number++) {
    f.projects.push({ id: "OTHER" + number, content: { __typename: "Issue", number: 1000 + number,
      repository: { nameWithOwner: "GemsForge/dev-wiki-api" } }, fieldValues: { nodes: [] } });
  }
  f.projects.push({ id: "ITEMI170", content: { __typename: "Issue", number: 170,
    repository: { nameWithOwner: "GemsForge/dev-wiki-api" } }, fieldValues: { nodes: [] } });
  await f.run({ ISSUE_NUMBER: "170" });
  assert.equal(f.projects.length, 150, "must not add the item again");
  assert.equal(f.failures(), 0);
  assert.ok(f.statuses.some((write) => write.itemId === "ITEMI170"));
});

test("without project-owner the token user's own Projects are used, as before", async () => {
  const f = fixture();
  await f.run({ ISSUE_NUMBER: "170" });
  assert.equal(f.viewerLookups(), 1);
  assert.equal(f.ownerLookups.length, 0);
  assert.ok(f.projectIds.length > 0 && f.projectIds.every((id) => id === "P7"));
});
test("project-owner targets an organization's Project for reads, adds and Status", async () => {
  const f = fixture();
  await f.run({ ISSUE_NUMBER: "170", PROJECT_NUMBER: "5", PROJECT_OWNER: "GemsForge-LLC" });
  assert.deepEqual(f.ownerLookups, [{ login: "GemsForge-LLC", number: 5 }]);
  assert.equal(f.viewerLookups(), 0, "must not fall back to the token user's Project #5");
  assert.equal(f.projects.length, 1);
  assert.ok(f.statusWrites() > 0);
  assert.ok(f.projectIds.every((id) => id === "ORG5"));
  assert.equal(f.failures(), 0);
});
test("project-owner also accepts a user login", async () => {
  const f = fixture();
  await f.run({ ISSUE_NUMBER: "170", PROJECT_OWNER: "GemsForge" });
  assert.ok(f.projectIds.every((id) => id === "P7"));
  assert.equal(f.failures(), 0);
});
test("project-owner fails clearly for a missing Project, unknown owner or bad login", async () => {
  for (const [env, pattern] of [
    [{ PROJECT_NUMBER: "9", PROJECT_OWNER: "GemsForge-LLC" }, /could not read Project #9 owned by GemsForge-LLC/],
    [{ PROJECT_OWNER: "nobody-here" }, /No organization or user named nobody-here/],
    [{ PROJECT_OWNER: "bad login!" }, /must be a GitHub organization or user login/],
  ]) {
    const f = fixture();
    await assert.rejects(f.run({ ISSUE_NUMBER: "170", ...env }), pattern);
    assert.equal(f.projects.length, 0);
    assert.equal(f.statusWrites(), 0);
  }
});
