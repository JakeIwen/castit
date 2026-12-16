#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
shopt -s nullglob
patches=("$here"/patches/*.patch)
# While any dependency needs a patch, a missing patch file is a broken checkout, not a no-op.
(( ${#patches[@]} )) || { echo "No patches found in $here/patches" >&2; exit 1; }

for patch_file in "${patches[@]}"; do
  filename=${patch_file##*/}
  spec=${filename%.patch}
  if [[ "$spec" != ?*+?* ]]; then
    echo "Expected a name+version.patch filename, got $filename" >&2
    exit 1
  fi
  name=${spec%+*}
  expected=${spec##*+}
  package="$here/node_modules/$name"
  if [[ ! -f "$package/package.json" ]]; then
    echo "$filename requires installed $name@$expected; run npm ci in $here first" >&2
    exit 1
  fi
  actual=$(node -p 'require(process.argv[1]).version' "$package/package.json")
  if [[ "$actual" != "$expected" ]]; then
    echo "$filename requires $name@$expected, but $name@$actual is installed" >&2
    exit 1
  fi

  # A forced reverse dry run only succeeds if every hunk is already applied.
  if patch -d "$package" -p1 --dry-run --reverse --force --fuzz=0 < "$patch_file" >/dev/null 2>&1; then
    continue
  fi
  if ! patch -d "$package" -p1 --dry-run --forward --batch --fuzz=0 < "$patch_file" >/dev/null ||
     ! patch -d "$package" -p1 --forward --batch --fuzz=0 < "$patch_file"; then
    echo "Failed to apply $filename to $name@$actual" >&2
    exit 1
  fi
done
