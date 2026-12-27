#!/usr/bin/env bash
# The steps of a release that need no GitHub access, so each also runs on a maintainer's machine.
# See docs/guide/releasing.md and decisions 028 and 029.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
name=mini-edith

fail() {
  echo "release: $*" >&2
  exit 1
}

package_version() {
  node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$root/package.json"
}

# Refuses a tag that is not v<version in package.json>, is not checked out, or is not on master.
check() {
  local tag=$1 version commit
  [[ $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail "'$tag' is not a vX.Y.Z tag"
  version=$(package_version)
  [[ $tag == "v$version" ]] || fail "tag $tag does not match version $version in package.json"
  commit=$(git -C "$root" rev-parse --verify --quiet "refs/tags/$tag^{commit}") || fail "tag $tag does not exist"
  [[ $commit == "$(git -C "$root" rev-parse HEAD)" ]] || fail "tag $tag is not the checked-out commit"
  git -C "$root" merge-base --is-ancestor "$commit" "${RELEASE_BRANCH:-origin/master}" ||
    fail "tag $tag is not on ${RELEASE_BRANCH:-origin/master}"
}

# Packs the built CLI into <dir>/mini-edith-<version>.tgz with its SHA-256 file beside it. The archive can be published
# to npm; the checkout cannot, because `private` is removed from the archive's package.json only.
pack() {
  local out=$1 archive work
  archive="$name-$(package_version).tgz"
  [[ -f $root/dist/$name.js ]] || fail "dist/$name.js is missing; run bun run build first"
  mkdir -p "$out"
  out=$(cd "$out" && pwd)
  [[ ! -e $out/$archive ]] || fail "$out/$archive exists already"
  work=$(mktemp -d)
  # shellcheck disable=SC2064 # The path is known now, and the variable is gone when the trap runs.
  trap "rm -rf '$work'" EXIT
  (cd "$root" && npm pack --loglevel=error --ignore-scripts --pack-destination "$work" >/dev/null)
  tar -xzf "$work/$archive" -C "$work"
  (cd "$work/package" && npm pkg delete private --loglevel=error &&
    npm pack --loglevel=error --ignore-scripts --pack-destination "$out" >/dev/null)
  (cd "$out" && shasum -a 256 "$archive" >"$archive.sha256")
}

# Installs the archive in <dir> into an empty folder and checks that its command prints the version.
verify() {
  local out=$1 version archive prefix printed
  version=$(package_version)
  archive="$name-$version.tgz"
  out=$(cd "$out" && pwd)
  (cd "$out" && shasum -a 256 -c "$archive.sha256" >/dev/null) || fail "$archive does not match its SHA-256 file"
  prefix=$(mktemp -d)
  # shellcheck disable=SC2064 # The path is known now, and the variable is gone when the trap runs.
  trap "rm -rf '$prefix'" EXIT
  npm install --global --loglevel=error --no-audit --no-fund --prefix "$prefix" "$out/$archive" >/dev/null
  printed=$("$prefix/bin/$name" --version)
  [[ $printed == "$version" ]] || fail "the installed command prints version $printed, not $version"
  "$prefix/bin/$name" --help >/dev/null
}

# Prints the release notes: docs/releases/<tag>.md if there is one, then the commits since the previous release tag,
# or all of them for the first one.
notes() {
  local tag=$1 previous range
  if [[ -f $root/docs/releases/$tag.md ]]; then
    cat "$root/docs/releases/$tag.md"
    echo
  fi
  range="refs/tags/$tag"
  if previous=$(git -C "$root" describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' "refs/tags/$tag^" 2>/dev/null); then
    range="refs/tags/$previous..$range"
    echo "Changes since $previous:"
  else
    echo "First release. Changes:"
  fi
  echo
  git -C "$root" log --no-merges --reverse --format='- %s (%h)' "$range"
  echo
  echo "To install, see [Install](https://github.com/tranphucbol/mini-edith/blob/$tag/docs/guide/install.md)."
}

case "${1-}:$#" in
  check:2 | pack:2 | verify:2 | notes:2) "$1" "$2" ;;
  *) fail "usage: scripts/release.sh check <tag> | pack <dir> | verify <dir> | notes <tag>" ;;
esac
