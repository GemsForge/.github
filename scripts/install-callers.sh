#!/usr/bin/env zsh
# Install the standard GemsForge caller workflows into a repository checkout.
#
# Usage: scripts/install-callers.sh [--cloudflare-site] <local-checkout-path>
#
# --cloudflare-site also installs templates/cloudflare-site/*.yml: site checks,
# staging and production deploys and on-demand smoke checks for a Cloudflare
# Worker site. Existing copies of those files are left alone (their `with:`
# values are per-repository), so a second run never overwrites them.
#
# Copies templates/workflows/*.yml into <checkout>/.github/workflows/ and
# removes the superseded per-repository copies listed below. It does not
# commit, push, or touch repository settings: review the diff and open a PR.
# Repository-specific build/test workflows are left untouched.
set -euo pipefail
site=0
if [[ ${1:-} == --cloudflare-site ]]; then site=1; shift; fi
(( $# == 1 )) || { print -u2 "Usage: $0 [--cloudflare-site] <local-checkout-path>"; exit 2; }
checkout=${1:A}
here=${0:A:h:h}
[[ -e $checkout/.git ]] || { print -u2 "$checkout is not a git checkout."; exit 2; }

superseded=(branch-policy.yml label-policy.yml sync-pr-metadata.yml)
dest=$checkout/.github/workflows
mkdir -p $dest
for name in $superseded; do
  if [[ -f $dest/$name ]]; then rm $dest/$name; print "removed  .github/workflows/$name"; fi
done
for file in $here/templates/workflows/*.yml; do
  cp $file $dest/${file:t}
  print "installed .github/workflows/${file:t}"
done
if (( site )); then
  for file in $here/templates/cloudflare-site/*.yml; do
    if [[ -f $dest/${file:t} ]]; then print "kept      .github/workflows/${file:t} (already present)"; continue; fi
    cp $file $dest/${file:t}
    print "installed .github/workflows/${file:t}"
  done
  print "\nCloudflare site: set the with: values, then set up the environments:\nhttps://github.com/GemsForge/platform/blob/staging/standards/cloudflare-site-lifecycle.md"
fi
print "\nNext: review 'git -C $checkout diff', update branch-protection check names, open a PR."
