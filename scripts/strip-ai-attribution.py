#!/usr/bin/env python3
"""Remove AI attribution lines from GitHub issue, PR, comment and review bodies.

Usage:
  python3 scripts/strip-ai-attribution.py [--apply] [--days N | --all]
                                          [--item owner/repo#N ...] [--json PATH]

Without --apply it only lists what it would change. It uses the signed-in gh
CLI (or GH_TOKEN). It looks at every issue and PR updated in the last --days
days (default 2) in the GemsForge and GemsForge-LLC accounts, or only the
--item entries when given, and cleans:
  - the issue or PR body
  - issue comments (the PR conversation)
  - PR review bodies and PR review (inline code) comments
A body that would become empty is skipped and listed, never blanked.
"""
import argparse, datetime, json, re, subprocess, sys

OWNERS = ["GemsForge", "GemsForge-LLC"]

# Whole lines that are AI attribution: "Generated with/by Claude Code" footers,
# claude.ai/code session and project-thread links (incl. "Requested by" lines),
# Co-Authored-By: Claude and Claude-Session trailers, and the hidden
# claude-projects-attribution marker comment.
LINE = re.compile(
    r"(?im)^.*(generated (with|by) \[?claude code|claude\.ai/code|^co-authored-by: claude"
    r"|^claude-session:|<!--\s*claude-projects-attribution).*$\n?"
)


def clean(body):
    """Return body without attribution lines and any trailing --- rule they leave."""
    t = LINE.sub("", body or "")
    t = re.sub(r"(\n\s*-{3,}\s*)+\s*$", "", t.rstrip())
    return t.strip() + "\n"


def needs_change(body):
    return clean(body).strip() != (body or "").strip()


def gh(*args, data=None):
    r = subprocess.run(["gh", "api", *args], input=data, capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(r.stderr.strip() or f"gh api {' '.join(args)} failed")
    return json.loads(r.stdout) if r.stdout.strip() else None


def pages(path):
    sep = "&" if "?" in path else "?"
    page = 1
    while True:
        batch = gh(f"{path}{sep}per_page=100&page={page}")
        yield from batch
        if len(batch) < 100:
            return
        page += 1


class Run:
    def __init__(self, apply):
        self.apply = apply
        self.found, self.changed, self.skipped = [], [], []

    def fix(self, kind, api_url, html_url, body, method="PATCH"):
        if not needs_change(body):
            return
        new = clean(body)
        self.found.append(html_url)
        if not new.strip():
            self.skipped.append(html_url)
            print("SKIP (would be empty; delete by hand if wanted)", kind, html_url)
            return
        print(("FIX " if self.apply else "WOULD FIX ") + kind, html_url)
        if self.apply:
            gh("-X", method, api_url, "--input", "-", data=json.dumps({"body": new}))
            self.changed.append(html_url)

    def item(self, repo, it):
        """Clean one issue or PR: body, comments and, for a PR, reviews."""
        self.fix("body", it["url"], it["html_url"], it.get("body"))
        if it.get("comments", 1):
            for c in pages(f"repos/{repo}/issues/{it['number']}/comments"):
                self.fix("comment", c["url"], c["html_url"], c.get("body"))
        if "pull_request" in it:
            n = it["number"]
            for r in pages(f"repos/{repo}/pulls/{n}/reviews"):
                self.fix("review", f"repos/{repo}/pulls/{n}/reviews/{r['id']}",
                         r["html_url"], r.get("body"), method="PUT")
            for c in pages(f"repos/{repo}/pulls/{n}/comments"):
                self.fix("review comment", c["url"], c["html_url"], c.get("body"))


def repos():
    for r in pages("user/repos?affiliation=owner,organization_member&sort=full_name"):
        if r["owner"]["login"] in OWNERS and not r.get("archived"):
            yield r["full_name"]


def parse_item(s):
    m = re.fullmatch(r"([\w.-]+/[\w.-]+)#(\d+)", s)
    if not m:
        raise SystemExit(f"--item must look like owner/repo#123, got {s!r}")
    return m.group(1), int(m.group(2))


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--apply", action="store_true", help="make the changes (default: dry run)")
    p.add_argument("--days", type=int, default=2, help="look at items updated in the last N days")
    p.add_argument("--all", action="store_true", help="look at every issue and PR")
    p.add_argument("--item", action="append", default=[], help="only this item, owner/repo#N (repeatable)")
    p.add_argument("--json", help="write a summary (counts and URLs) to this file")
    a = p.parse_args(argv)

    run = Run(a.apply)
    if a.item:
        for repo, n in map(parse_item, a.item):
            run.item(repo, gh(f"repos/{repo}/issues/{n}"))
        scope = ", ".join(a.item)
    else:
        since = "" if a.all else (datetime.datetime.now(datetime.timezone.utc)
                                  - datetime.timedelta(days=a.days)).strftime("%Y-%m-%dT%H:%M:%SZ")
        for repo in repos():
            path = f"repos/{repo}/issues?state=all" + (f"&since={since}" if since else "")
            for it in pages(path):
                run.item(repo, it)
        scope = "all items" if a.all else f"items updated since {since}"

    verb = "fixed" if a.apply else "would change"
    print(f"{len(run.found)} post(s) with AI attribution in {scope}; "
          f"{len(run.changed) if a.apply else len(run.found) - len(run.skipped)} {verb}; "
          f"{len(run.skipped)} skipped.")
    if a.json:
        with open(a.json, "w") as f:
            json.dump({"apply": a.apply, "scope": scope, "found": len(run.found),
                       "changed": len(run.changed), "skipped": len(run.skipped),
                       "changed_urls": run.changed, "skipped_urls": run.skipped,
                       "found_urls": run.found}, f, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
