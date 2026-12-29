#!/bin/bash
# Plain git, no app: the current fetch loses "my commit"; the proposed rule keeps it and always ends.
set -u
TOP=$(mktemp -d); trap 'chmod -R u+w "$TOP"; rm -rf "$TOP"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
FAILED=0
fresh() { # a new repository, with pull request 5 at "pr one"
  D=$(mktemp -d "$TOP/XXXXXX"); git init -q --bare -b main "$D/o.git"; git init -q -b main "$D/w"; cd "$D/w"
  git commit -q --allow-empty -m init; BASE=$(git rev-parse HEAD); git remote add origin "$D/o.git"; push 'pr one' $BASE; }
push() { local c; c=$(git commit-tree "$2^{tree}" -p "$2" -m "$1"); git push -qf origin "$c:refs/pull/5/head"; }
subj() { git log -1 --format=%s "$1" --; }
mine() { # branch: commits "my commit" there in a worktree, then removes the worktree
  git worktree add -q "$D/m" "$1"; git -C "$D/m" commit -q --allow-empty -m 'my commit'; MINE=$(git rev-parse "$1"); git worktree remove "$D/m"; }
kept() { [ -n "$(git branch --contains "$MINE")" ] && echo kept || echo LOST; }
check() { if [ "$2" = "$3" ]; then echo "ok   $1: $2"; else echo "FAIL $1: got $2, want $3"; FAILED=1; fi; }
exists() { git show-ref --verify --quiet "refs/heads/$1"; }

# The rule. Head name: create without -f; any refusal falls back to pr-5, once.
# pr-5, pr-5-2...: a name that exists is moved with -f only when free of worktrees and own commits; a refusal goes on.
# A name that doesn't exist is created without -f; a refusal stops with git's own error.
# It ends: only finitely many names exist, each is tried once, and the first missing one either works or stops.
open() {
  local head="${1:-}" ref=refs/werk/pull/5 n=1 b own
  git fetch -qf origin "pull/5/head:$ref" || return 1
  if [ -n "$head" ] && ! exists "$head" && git branch --no-track -- "$head" $ref 2>/dev/null; then echo "$head"; return; fi
  while :; do
    [ $n = 1 ] && b=pr-5 || b=pr-5-$n
    n=$((n+1))
    if ! exists "$b"; then git branch --no-track -- "$b" $ref || return 1; echo "$b"; return; fi
    git worktree list --porcelain | grep -qx "branch refs/heads/$b" && continue
    own=$(git rev-list -n1 "$ref..refs/heads/$b") || continue
    [ -n "$own" ] && continue
    git branch -f --no-track -- "$b" $ref 2>/dev/null && { echo "$b"; return; }
  done; }
export -f open exists

echo "$(git --version)"
echo "== CURRENT CODE =="
fresh; git fetch -qf origin pull/5/head:refs/heads/pr-5; mine pr-5
echo "before reopening, pr-5: $(subj pr-5)"
git fetch -qf origin pull/5/head:refs/heads/pr-5
echo "after reopening,  pr-5: $(subj pr-5); my commit: $(kept)"

echo "== PROPOSED RULE =="
fresh
b=$(open main); check 'first open' "$b/$(subj $b)" 'pr-5/pr one'
mine pr-5
b=$(open main); check 'own commit kept, next name' "$b/$(subj $b)/$(subj pr-5)" 'pr-5-2/pr one/my commit'
git worktree add -q "$D/b" pr-5-2
b=$(open main); check 'pr-5-2 checked out' "$b" pr-5-3
git worktree remove "$D/b"; push 'pr two' refs/werk/pull/5
b=$(open main); check 'nothing of its own moves on' "$b/$(subj $b)" 'pr-5-2/pr two'
push 'pr rewritten' $BASE
b=$(open main); check 'force-pushed, old one kept' "$b/$(subj $b)/$(subj pr-5-2)" 'pr-5-4/pr rewritten/pr two'
b=$(open ''); check 'gh missing' "$b" pr-5-4
check 'main untouched, my commit' "$(subj main)/$(kept)" init/kept

fresh; open main >/dev/null; git worktree add -q "$D/r" pr-5
git -C "$D/r" rebase -q -f -x false $BASE >/dev/null 2>&1; push 'pr two' refs/werk/pull/5
check 'rebase hides pr-5 from the list' "$(git worktree list --porcelain | grep -c refs/heads/pr-5)" 0
b=$(open main); check 'rebase, nothing of its own' "$b/$(subj $b)/$(subj pr-5)" 'pr-5-2/pr two/pr one'

fresh; open main >/dev/null; mine pr-5; git worktree add -q "$D/r" pr-5
git -C "$D/r" rebase -q -f -x false $BASE >/dev/null 2>&1
b=$(open main); check 'rebase, own commit' "$b/$(subj pr-5)/$(kept)" 'pr-5-2/my commit/kept'

fresh; git branch feat/x; mine feat/x
b=$(open feat); check 'feat against feat/x' "$b/$(subj $b)/$(subj feat/x)/$(kept)" 'pr-5/pr one/my commit/kept'

fresh; git branch keep; b=$(open -D); check 'head name that looks like an option' "$b/$(subj keep)" pr-5/init

fresh; open main >/dev/null; mine pr-5; before=$(git for-each-ref refs/heads)
chmod -R a-w .git/refs/heads
out=$(perl -e 'alarm 10; exec @ARGV' bash -c 'open main' 2>&1); code=$?
chmod -R u+w .git/refs/heads
check 'refs not writable: stops with an error (142 = timed out)' "$code" 1
echo "     git said: $out"
check 'refs not writable: branches as before' "$([ "$before" = "$(git for-each-ref refs/heads)" ] && echo same)/$(kept)" same/kept

fresh; open main >/dev/null; push 'pr two' refs/werk/pull/5; chmod -R a-w .git/refs/heads
perl -e 'alarm 10; exec @ARGV' bash -c 'open main' >/dev/null 2>&1; code=$?
chmod -R u+w .git/refs/heads
check 'refs not writable, reusable pr-5: stops too' "$code/$(subj pr-5)" '1/pr one'

echo "== UPSTREAM (branch.<name>.merge after creating from refs/werk/pull/5) =="
for mode in true always inherit simple; do
  fresh; git config branch.autoSetupMerge $mode; git fetch -qf origin pull/5/head:refs/werk/pull/5
  git branch plain refs/werk/pull/5 2>/dev/null; p=$?
  b=$(open main)
  echo "$mode: without the flag exit $p, upstream '$(git config branch.plain.merge)'; with --no-track '$(git config branch.$b.merge)'"
  check "no upstream, $mode" "$b/$(git config branch.$b.merge)" pr-5/
done
exit $FAILED
