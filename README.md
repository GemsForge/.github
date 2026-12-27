# GemsForge shared GitHub workflows

One place for the GitHub Actions policy and automation every GemsForge repository uses. Fix a workflow here once; every repository picks it up on its next run.

## How it works

Each repository keeps four short **caller** files that never change. They point at the **reusable workflows** in this repository:

```text
your-repo/.github/workflows/            GemsForge/.github/.github/workflows/
  gemsforge-policy.yml   ───uses──▶       branch-policy.yml, label-policy.yml
  commit-policy.yml      ───uses──▶       commit-policy.yml  (+ scripts/commit-policy.mjs)
  sync-issue-metadata.yml ──uses──▶       sync-issue-metadata.yml (issue/PR metadata + Project board)
  sync-labels.yml        ───uses──▶       sync-labels.yml    (+ labels.json)
```

Repository-specific build and test workflows (`ci.yml`, `console-checks.yml`, `database-validation.yml`, …) stay in their own repositories.

Cloudflare Worker sites (client websites) can also install a second, opt-in set of callers. See [Cloudflare site lifecycle](#cloudflare-site-lifecycle). A site that uses a shared package can add one more. See [Shared package updates](#shared-package-updates).

## Versioning

Callers use `@v1`, a moving tag.

- **Compatible fix:** merge to `main`, then release it. Every repository uses it on its next run. No per-repository edits.
  - **From anywhere, phone included:** Actions → *Release shared workflows* → Run workflow (branch `main`) → version, for example `1.8.0`. The workflow tags `main` as `v1.8.0` and moves `v1` there. It refuses a version that exists or isn't newer than the latest. It pushes with `PROJECTS_TOKEN`, because the "Protect release tags" ruleset lets only admins move `v*` tags. A cloud agent can start it too:
    ```sh
    gh api -X POST repos/GemsForge/.github/actions/workflows/release.yml/dispatches -f ref=main -f 'inputs[version]=1.8.0'
    ```
  - **From a terminal:**
    ```sh
    git tag -a v1.8.0 -m v1.8.0 && git tag -fa v1 -m "v1 -> v1.8.0" && git push origin v1.8.0 && git push -f origin v1
    ```
- **Breaking change** (renamed input, changed check name, new required setting): tag `v2`, update the callers in `templates/workflows/`, and migrate repositories one PR at a time.
- Exact releases are also tagged (`v1.0.0`, `v1.1.0`, …) so a repository can pin one if it ever needs to.

## Per-repository settings

Callers are identical everywhere. Differences live in repository variables and secrets:

| Setting | Kind | Used by | Default |
| --- | --- | --- | --- |
| `PROJECT_NUMBER` | variable | sync-issue-metadata | blank: Project board skipped |
| `PROJECT_OWNER` | variable | sync-issue-metadata | blank: the token user's own Projects. Set it to the organization (or user) that owns the board, e.g. `GemsForge-LLC` |
| `PROJECTS_TOKEN` | secret | sync-issue-metadata, package-update | classic PAT, `project` + `repo` |
| `ALLOWED_BASE_BRANCHES` | variable | branch policy | blank: default branch only |
| `REQUIRE_CLOSING_KEYWORD` | variable | branch policy | `false`: a plain `#N` is enough |
| `Scripts/commit-policy.json` → `legacyBase` (read from the default branch) | file | commit policy | none: every commit is checked |

```sh
gh variable set ALLOWED_BASE_BRANCHES --body "master,master-toolkit" --repo GemsForge/GemsForgeAPI
```

## Branch policy rules

`branch-policy.yml` fails a pull request when any of these is wrong:

- **Base:** the PR targets a branch outside `ALLOWED_BASE_BRANCHES` (or the default branch when that is blank).
- **Branch name:** the head branch isn't `<type>/<KEY>-<issue-number>-<short-description>`, or its key and number differ from the PR title's. Example: `fix/GHUB-533-policy-on-pull-request`. The older `fix/533-…` still passes during the move to keys.
- **Release branch:** a PR into `master` or `main`, where that isn't the default branch, isn't from `chore/<KEY>-<issue-number>-release-<YYYY-MM-DD>` (GemsForge/platform `decisions/0009`). Example: `chore/PORT-526-release-2026-12-12` passes; `chore/PORT-526-promote-staging` fails.
- **Issue link:** the PR body doesn't reference the branch's issue (`Closes #N` when `REQUIRE_CLOSING_KEYWORD` is `true`).

**Callers must use `pull_request`:** GitHub refuses `pull_request_target` on public repositories, so a caller on that trigger ends in `startup_failure`, adds no check to the PR, and the policy silently never runs. Re-run `scripts/install-callers.sh` on any repository whose `gemsforge-policy.yml` still says `pull_request_target`.

## Board status and the QA verdict line

`sync-issue-metadata` sets a story's Project Status from the repository's current state, whatever event triggered it:

| State | Status |
| --- | --- |
| Issue with no branch or PR | Backlog |
| Branch `<type>/<KEY>-<issue>-…` exists | In progress |
| Open PR (draft included) | In review |
| The latest verdict on the PR's **current head commit** is an approval | Approved |
| Closing PR merged into `staging` (or the default branch), story closed | Done |
| Release PR merged into `master` or `main`, release story closed | Done |

**A story closes when its PR merges into `staging`** (owner decision, 21 Dec 2026, #37). The workflow closes it on a merge into `staging` or the default branch, so a story never waits for a release to `master`. A merge into any other branch leaves it open.

**A release story closes when its release PR merges into `master` or `main`.** The PR must come from `chore/<KEY>-<issue>-release-<YYYY-MM-DD>` and say `Closes #<issue>`. Only that story closes, and the release branch isn't deleted. Example: `chore/GFUI-165-release-2026-12-22` merged into `master` with `Closes #165` closes #165.

A verdict is either a real GitHub review (Approve or Request changes), or a **comment review whose first line is the QA verdict line**. Use the comment form because GitHub blocks self-approval, and every GemsForge agent works as the account that opened the PR:

```text
QA-PP: Approved
QA-PP: Changes requested
```

- Bold or a `QA:` prefix also work (`**QA-PP: Approved**`). The rest of the review (criteria mapping, commands, results) goes below that line.
- Only the owner, members and collaborators can give a comment verdict. Anyone else's comment is ignored, because anyone can comment on a public repository.
- Other comment reviews change nothing.
- New commits void earlier verdicts, so the card goes back to In review until QA reviews the new head. The caller listens to `pull_request: synchronize` for this; repositories installed before that change pick it up when `scripts/install-callers.sh` is run again.

## Add the standard workflows to a repository

```sh
scripts/install-callers.sh ~/GitRepositories/<repo>
```

This copies `templates/workflows/*.yml` into the repository and removes the superseded copies (`branch-policy.yml`, `label-policy.yml`, `sync-pr-metadata.yml`). It does not commit. Review the diff and open a PR.

To also connect a Project board (token on the clipboard):

```sh
scripts/bootstrap-project-board.sh GemsForge/<repo> <project-number> ~/GitRepositories/<repo>
```

New repositories created from [`GemsForge/repo-template`](https://github.com/GemsForge/repo-template) already include the callers.

## Cloudflare site lifecycle

The same story → `staging` → release PR → `master` lifecycle the tax client platform uses, as reusable workflows any Cloudflare Worker site can call. Nothing client-specific is in the workflows or the callers: each client's Worker, database, bucket and host live in GitHub environments.

```text
your-site/.github/workflows/            GemsForge/.github/.github/workflows/
  site-checks.yml        ───uses──▶       node-checks.yml               (PRs, pushes to staging and master)
  deploy-staging.yml     ───uses──▶       cloudflare-worker-deploy.yml  (push to staging, or Run workflow)
  deploy-production.yml  ───uses──▶       cloudflare-worker-deploy.yml  (push to master, behind two gates)
  site-smoke.yml         ───uses──▶       cloudflare-smoke.yml          (Run workflow)
                                          + scripts/cloudflare/render-wrangler.mjs, smoke.mjs
```

Install them with `scripts/install-callers.sh --cloudflare-site <checkout>`, then edit only the `with:` values (test and check commands, smoke paths). A second run keeps your edited copies.

A deploy runs three jobs. **Guard** (no environment, no secrets) refuses a run whose GitHub environment isn't `<target>` or `<client>-<target>`, and any production run from a ref other than `master`, so a manual staging run can never reach a live site. **Test** (no environment, no secrets) installs and runs the test and check commands. **Deploy** enters the environment: confirm its settings, install, build, render a temporary Wrangler config (`workers_dev: false`, `keep_vars: true`, no routes or vars, so dashboard-managed routes, variables and secrets survive; resource names validated), apply pending D1 migrations, deploy with Wrangler 4, then smoke-check `https://SITE_HOST`. It stops at the first failure.

| Setting | Kind | Where |
| --- | --- | --- |
| `CF_STAGING_DEPLOY_ENABLED` | variable | repository; `true` turns on staging deploys |
| `CF_PRODUCTION_DEPLOY_ENABLED`, `CF_PRODUCTION_ASSETS_READY` | variable | repository; both `true` turn on production deploys |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | secret | each environment |
| `CF_D1_DATABASE_ID` | secret | each environment, when the Wrangler config declares D1 |
| `CF_WORKER_NAME`, `SITE_HOST` | variable | each environment |
| `CF_D1_DATABASE_NAME` | variable | each environment, with D1 |
| `CF_R2_BUCKET_NAME`, `CF_R2_BINDING` | variable | each environment, optional (binding defaults to `MEDIA`) |
| `SMOKE_FORBIDDEN_TEXT` | variable | each environment, optional: template placeholder text the homepage must not show (use it on production) |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | secret | each environment, only for a site behind Cloudflare Access: a service token the smoke check sends on `/` and the JSON paths |

**Sites behind Cloudflare Access.** Create an Access service token, add its ID and secret as the two secrets above, and give the site's Access application a **Service Auth** policy that includes that token. Only the shared smoke step sees the token. Denied paths are always checked without it, so `smoke-denied-paths: "/"` confirms Access still refuses an anonymous visitor.

The callers pass `secrets: inherit` because environment secrets can only be read by the job that enters the environment, which is the shared job. Because every client's token passes through `@v1`, protect `v*` tags in this repository (Settings → Rules → Rulesets → a tag ruleset that restricts updates and deletions to admins). Per-client setup, first-deploy checklist and rollback: [Cloudflare site lifecycle runbook](https://github.com/GemsForge/platform/blob/staging/standards/cloudflare-site-lifecycle.md) in GemsForge/platform.

## Shared package updates

**What it does:** `package-update.yml` checks a GemsForge package for a newer GitHub release. When there is one, it opens one story and one ready pull request into `staging`. A person approves it; nothing merges or deploys by itself.

```mermaid
%% title: How a new package version reaches a site
%% caption: The workflow stops at the pull request; a person approves the merge.
flowchart TB
  A[Daily schedule or Run workflow] --> B{Newer release?}
  B -- no --> C[Stop]
  B -- yes --> D{Checksum matches?}
  D -- no --> E[Fail, nothing written]
  D -- yes --> F{Pull request open?}
  F -- no --> G[Open a story and a pull request]
  F -- yes --> H[Add the new version to it]
  G --> I[The site's own checks run]
  H --> I
  I --> J[A person approves the merge]
```

**Caption:** the workflow stops at the pull request; a person approves the merge.

**Before you start:**

- **The site** uses npm with a `package-lock.json`, and installs the package from `vendor/gemsforge/`, for example `"@gemsforge/messenger": "file:vendor/gemsforge/gemsforge-messenger-0.1.0.tgz"`.
- **The token:** the `PROJECTS_TOKEN` secret the metadata sync already uses (classic PAT, `repo` scope). A pull request opened with the built-in token starts no checks.
- **The release** in GemsForge/ui is tagged `<package>@<version>` and carries two files: the `npm pack` file and its `sha256sum` output. For `@gemsforge/messenger@0.2.0` they are `gemsforge-messenger-0.2.0.tgz` and `gemsforge-messenger-0.2.0.tgz.sha256`. The release text is the changelog.

**Set it up:**

1. **Copy the caller** into the site, in a story branch:
   ```sh
   cp templates/package-update/update-messenger.yml ~/GitRepositories/<repo>/.github/workflows/
   ```
2. **Edit the `with:` values** if needed: `base-branch`, and `milestone` (the title of an open milestone).
3. **Merge it**, then try it: Actions → *Update shared messenger* → Run workflow with *dry run* checked. The run summary shows the pull request it would open.

**Example:** a site has messenger 0.1.0 and 0.2.0 is released. The next run opens story 512 and a pull request from `chore/PORT-512-update-gemsforge-messenger`, both titled `chore(deps): PORT-512 update @gemsforge/messenger to 0.2.0`. If 0.3.0 comes out first, the same pull request moves to 0.3.0 and lists both changelogs.

| Situation | What happens |
| --- | --- |
| You don't want this version | Close the pull request without merging. That version is skipped. Its story stays open and carries the next version |
| You changed your mind | Reopen the closed pull request |
| You pushed a fix to its branch | It is kept. A newer version is added as a new commit, never a force-push |
| The checksum is wrong or missing | The run fails and nothing is written |
| The update would change another package the site installs itself | The run fails and names it. Update that package first |
| The base branch moved and the pull request conflicts | Resolve it on the branch, as for any pull request |

**Limits:**

- **The checksum** catches a damaged or swapped download. It sits on the same release as the file, so it can't prove who made the release.
- **Generated files** aren't rewritten. A site that generates files from `@gemsforge/ui` or `@gemsforge/tokens` keeps using its own update script for those two.
- **The schedule** runs only from the site's default branch, and only where GitHub Actions can start jobs.

## Story template

`.github/ISSUE_TEMPLATE/story.md` is the default **Story** issue template for every repository owned by the `GemsForge` account that has no `.github/ISSUE_TEMPLATE` folder of its own. Repositories under another account or organization (for example client work in `GemsForge-LLC`) don't get it unless that owner has its own public `.github` repository with a copy (GitHub reads it from this public repository's default branch). It is a Markdown template, not an issue form, so its `##` headers match issues created with the `create-github-story.mjs` script.

A story has two layers:

- **The owner writes** Story (`As the owner, I want …, so …`) and Outcome, plus optional Acceptance criteria and Notes.
- **An agent adds** a `## Plan` section before work starts: Scope, Non-goals, Acceptance criteria, Verification, Risks, Delivery checks and Relationships. The rule is in the shared AGENTS block and the `refine-story` skill in [GemsForge/platform](https://github.com/GemsForge/platform).

Title: `type(scope): KEY-<issue> imperative description`, for example `feat(dashboard): PORT-399 add release button`. KEY is the repository's project key from `scripts/commit-policy.json` (`keys`); `#<issue>` still passes until its `hashFormUntil` date. Add the type label, the scope label and the repository's own milestone. A repository that adds its own issue templates replaces this one entirely, so copy `story.md` into it as well.

## Branch protection check names

Reusable-workflow checks are reported as `<caller job> / <job name>`:

| Check | Required? |
| --- | --- |
| `branch / Branch and issue linkage` | yes |
| `labels / Require type-compatible story label` | yes |
| `commits / Commit policy` | yes |
| `sync / Maintain issue relationships and metadata` | no |

Update a repository's protection rules when migrating it, because the old names (`Commit policy`, …) stop reporting.

## Change a shared workflow

1. Branch, edit, and add or adjust tests.
2. Run them locally:
   ```sh
   node --test .github/tests/sync-issue-workflow.test.cjs
   node --test scripts/commit-policy.test.mjs
   node --test scripts/cloudflare/cloudflare.test.mjs
   node --test scripts/package-update/package-update.test.mjs
   ```
3. Merge, then move `v1` (or cut `v2` for breaking changes).

## Security

- This repository is public so public repositories can call it. It holds no secrets; callers pass only `PROJECTS_TOKEN` explicitly (not `secrets: inherit`), so the shared code never sees their other secrets.
- Policy workflows run on `pull_request` with read-only permissions and never check out or run pull-request code. (`pull_request_target` is refused on public repositories by default.)
- A called workflow can only narrow the permissions its caller grants.

## Remove AI footers

**What it does:** `strip-ai-attribution.yml` runs `scripts/strip-ai-attribution.py` every night (07:17 UTC) across GemsForge and GemsForge-LLC. It removes AI attribution from issue and PR bodies, PR conversation comments, PR review bodies and PR inline review comments. Cloud agent threads add those footers when they write to GitHub (owner decision, 12 Dec 2026: accepted, cleaned here).

- **Removed:** "Generated with/by Claude Code" lines and the `---` rule above them, `claude.ai/code` links (including "Requested by … project thread" lines), the hidden `<!-- claude-projects-attribution … -->` marker, `Co-Authored-By: Claude` and `Claude-Session:` lines. Nothing else.
- **Safe by default:** a body that would become empty is skipped and listed. A run by hand starts as a dry run.
- **Token:** `PROJECTS_TOKEN` (classic PAT, `repo`), because `GITHUB_TOKEN` writes only to this repository.
- **Output:** the run summary lists the counts and each changed URL; the `ai-footer-cleanup` artifact holds the same counts as JSON for the dashboard.

**Example:** a cloud thread opens a PR whose body ends in `_Generated by [Claude Code](https://claude.ai/code)_`. That night the run lists `FIX body https://github.com/GemsForge/ui/pull/60` and the footer is gone.

**Run it by hand:** Actions → *Remove AI footers* → Run workflow (uncheck *dry run* to apply), or from a terminal signed in to `gh`:

```sh
python3 scripts/strip-ai-attribution.py                       # dry run, last 2 days
python3 scripts/strip-ai-attribution.py --apply --days 7       # apply, last 7 days
python3 scripts/strip-ai-attribution.py --apply --item GemsForge/platform#168
```

A cloud agent session can't use the script: its GitHub path adds the footer back on every edit. Run it here or on a signed-in machine.

## Contents

| Path | Purpose |
| --- | --- |
| `.github/workflows/*.yml` | Reusable workflows (`on: workflow_call`), plus `ci.yml` for this repository's own tests and `release.yml` to release them |
| `.github/tests/` | Offline test of the sync workflow's inline script |
| `scripts/commit-policy.*` | Commit-subject validator, shared config, tests |
| `scripts/install-git-hooks.mjs`, `.githooks/pre-push` | Optional local pre-push hook |
| `scripts/install-callers.sh` | Install or refresh callers in a repository |
| `scripts/bootstrap-project-board.sh` | Connect a repository to a Project board |
| `templates/workflows/` | The caller files every repository uses |
| `templates/cloudflare-site/` | Opt-in callers for Cloudflare Worker sites |
| `scripts/cloudflare/` | Deploy-config renderer and smoke check used by the Cloudflare workflows, with tests |
| `templates/package-update/`, `scripts/package-update/` | Opt-in caller and the script that opens package update pull requests, with tests |
| `scripts/strip-ai-attribution.py`, `scripts/test_strip_ai_attribution.py` | AI-footer cleanup used by `strip-ai-attribution.yml`, with tests |
| `labels.json` | Shared label catalog |
| `.github/ISSUE_TEMPLATE/story.md` | Default Story issue template for every repository |
