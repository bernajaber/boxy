#!/bin/zsh
# Runs optimize storage from main and from the fix on two copies of one data folder left by a real mid-save kill.
# Usage: same-data.sh <crashed data folder> <main checkout> <fixed checkout>
set -e
stored() { find "$1/preview-assets" -name '*.gz' -exec basename {} \; | sort }
work=$(mktemp -d)
for v in main fix; do
  cp -Rp "$1" "$work/$v"
  [[ $v == main ]] && tree=$2 || tree=$3
  echo "== $v: $(git -C "$tree" rev-parse --short HEAD), changed files: $(git -C "$tree" status --short | wc -l | tr -d ' ')"
  stored "$work/$v" > "$work/$v.before"
  echo "stored files before: $(wc -l < "$work/$v.before" | tr -d ' ')"
  (cd "$tree/packages/host" && node --import tsx --import ./raw-loader.mjs scripts/optimize-storage.ts --data-dir "$work/$v" 2>&1)
  stored "$work/$v" > "$work/$v.after"
  echo "original stored files deleted: $(comm -23 "$work/$v.before" "$work/$v.after" | wc -l | tr -d ' ')"
  echo "original stored files kept:    $(comm -12 "$work/$v.before" "$work/$v.after" | wc -l | tr -d ' ')"
done
cmp "$work/main.before" "$work/fix.before" && echo "== both versions started from the same stored files"
rm -rf "$work"
