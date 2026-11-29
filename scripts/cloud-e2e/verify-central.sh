# Central-side acceptance checks for the cloud/ground federation.
# Usage on the cloud admin: sh scripts/cloud-e2e/verify-central.sh [central.git]
set -eu
REPO="${1:-/srv/memhub/central.git}"

echo "== central repo =="
git --git-dir="$REPO" rev-parse --is-bare-repository
echo "== refs =="
git --git-dir="$REPO" for-each-ref --format='%(refname)' refs/heads
echo "== master tree =="
git --git-dir="$REPO" ls-tree -r --name-only master
echo "== guard =="
if [ -x "$REPO/hooks/pre-receive" ]; then echo "pre-receive: executable"; else echo "pre-receive: MISSING"; exit 1; fi
echo "== private leak check =="
if git --git-dir="$REPO" ls-tree -r --name-only master | grep -Eq '^(knowledge-private|\.git-personal)/'; then
  echo "FAIL: personal state present in central master"
  exit 1
fi
echo "OK: central has no knowledge-private/.git-personal"
