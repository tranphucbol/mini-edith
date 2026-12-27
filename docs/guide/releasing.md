# Cut a release

For the maintainer. A pushed tag `vX.Y.Z` runs the checks and publishes the release; see
[decision 028](../decisions/028_github_releases.md).

1. Choose the version. While it is below 1.0.0, a new feature or a changed behaviour raises the middle number, and
   fixes alone raise the last one.
2. Set it as `version` in `package.json` and in the addresses in [Install](install.md) and the README. What a user must
   know before the list of commits goes into `docs/releases/vX.Y.Z.md`, which is optional. Merge that to `master`.
3. Wait until CI has passed on `master`, then tag that commit and push the tag:

   ```sh
   git switch master
   git pull
   git tag v0.2.0
   git push origin v0.2.0
   ```

4. Watch the run with `gh run watch`, then read the notes with `gh release view v0.2.0`. They hold that
   file, then the commit subjects since the previous tag; `gh release edit v0.2.0` changes them.

## When it fails

- **The tag does not match, or is not on `master`.** Nothing was published. Delete the tag with
  `git push --delete origin v0.2.0` and `git tag --delete v0.2.0`, correct it, and tag again.
- **A check failed.** Fix it on `master`, then delete the tag and tag the fixed commit.
- **GitHub or npm was unreachable, or the run was cancelled or killed.** Run the failed jobs again. A run killed while
  publishing leaves a draft release, which nobody else can see. The next run deletes every draft of its tag that was
  never public, one made by hand included, and publishes from the start.
- **The release is published already.** Its files are never replaced. If it shows both files, an earlier run finished;
  otherwise release a new version.

## Try it without publishing

In a clean clone, with the tag made locally and not pushed:

```sh
bun install --frozen-lockfile
bun run build
scripts/release.sh check v0.2.0
scripts/release.sh pack release
scripts/release.sh verify release
scripts/release.sh notes v0.2.0
```

`check` compares with `origin/master`; `RELEASE_BRANCH=<branch>` names another branch for a trial.
