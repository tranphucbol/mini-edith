# 028: GitHub Releases

Status: Accepted

## Decision

Pushing a tag `vX.Y.Z` publishes a GitHub Release from `.github/workflows/release.yml`, with two files:
`mini-edith-X.Y.Z.tgz` and `mini-edith-X.Y.Z.tgz.sha256`.

- **The archive is an npm package.** `npm pack` makes it, and `npm install -g <file or address>` installs it, so a
  user needs Node.js, which brings npm, and neither Bun nor the repository. It holds the built CLI, the docs, and the
  agent skill. npm fetches Playwright, its only dependency, at the exact version in `package.json`.
- **The npm registry comes second.** The same archive goes to npm after the release is public; see
  [decision 029](029_npm_publishing.md).
- **The tag must be the version.** The run fails unless the tag equals `v` and the version in `package.json`, and its
  commit is on `master`. The build stamps that version into the CLI, and the run installs the archive and compares
  what `--version` prints.
- **The same checks.** The release calls `ci.yml`, so a tag passes what a pull request passes.
- **Published files stay.** A second run for a tag whose release is published fails and changes nothing. `gh` uploads
  to a draft and publishes it last, so a run killed midway leaves only a draft. The next run deletes the drafts of its
  own tag that were never public, by their ids, and starts over.
- **Smallest rights.** Only the job that publishes the release can write to the repository. It runs no code of the
  repository or of its dependencies: it checks the archive's SHA-256 and calls `gh`. Actions are pinned to full
  commits, and a tag name reaches the shell only through an environment variable.
- **Logic in one script.** `scripts/release.sh` holds the tag check, the packing, the install check, and the notes, so
  they are tested and run without GitHub.

## Rationale

An archive with Playwright inside would need no registry at install time. It would be larger and add a second way to
lay out dependencies, and the browser is downloaded separately in any case.

## Consequences

The SHA-256 file sits beside the archive, so it shows a damaged download and not a replaced release. It covers
the archive only; npm checks Playwright against its registry.

A failed run can be run again until the release is published. A published mistake needs a new version.
