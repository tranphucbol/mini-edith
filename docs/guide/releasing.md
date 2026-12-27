# Cut a release

For the maintainer. A pushed tag `vX.Y.Z` runs the checks, publishes the release, and then publishes the same archive
to npm; see decisions [028](../decisions/028_github_releases.md) and [029](../decisions/029_npm_publishing.md).
Version 0.2.0 was published to npm by hand, so before the next release
[let the workflow publish](#let-the-workflow-publish-to-npm).

1. Choose the version. While it is below 1.0.0, a new feature or a changed behaviour raises the middle number, and
   fixes alone raise the last one.
2. Set it as `version` in `package.json` and in the addresses in [Install](install.md). What a user must know
   before the list of commits goes into `docs/releases/vX.Y.Z.md`, which is optional. Merge that to `master`.
3. Wait until CI has passed on `master`, then tag that commit and push the tag:

   ```sh
   git switch master
   git pull
   git tag v0.2.0
   git push origin v0.2.0
   ```

4. Watch the run with `gh run watch`, then read the notes with `gh release view v0.2.0`. They hold that
   file, then the commit subjects since the previous tag; `gh release edit v0.2.0` changes them. The `npm` job says
   in its annotations whether npm accepted the version.
5. npm processes a version before it shows it. Wait until `npm view mini-edith dist-tags` names the new one.

## When it fails

- **The tag does not match, or is not on `master`.** Nothing was published. Delete the tag with
  `git push --delete origin v0.2.0` and `git tag --delete v0.2.0`, correct it, and tag again.
- **A check failed.** Fix it on `master`, then delete the tag and tag the fixed commit.
- **GitHub or npm was unreachable, or the run was cancelled or killed.** Run the failed jobs again. A run killed while
  publishing leaves a draft release, which nobody else can see. The next run deletes every draft of its tag that was
  never public, one made by hand included, and publishes from the start.
- **The release is published already.** Its files are never replaced. If it shows both files, an earlier run finished;
  otherwise release a new version.
- **Only the `npm` job failed.** The GitHub Release is complete and stays so. Run the failed job again: it does nothing
  when npm has the archive already. `ENEEDAUTH` means that npm does not trust the workflow; see
  [below](#let-the-workflow-publish-to-npm). The job cannot see a version that npm is still processing, and npm's
  answers may be five minutes old, so after a publish wait until npm shows the version, and five minutes more.

## Let the workflow publish to npm

Do this just before the next release: npm drops a new trusted publisher that has not published within two days. With
npm 11.15 or newer:

```sh
npm login
npm trust github mini-edith --file release.yml --repo tranphucbol/mini-edith --allow-publish
npm trust list mini-edith
```

On npmjs.com it is the package's **Settings**, **Trusted Publisher**, **GitHub Actions**: user `tranphucbol`,
repository `mini-edith`, workflow `release.yml`, no environment, and direct publishing with `npm publish` allowed. Once
a release has been published that way, choose **Require two-factor authentication and disallow tokens** under
**Publishing access**.

If the two days pass, delete the publisher, add it again, and run the failed `npm` job again.

## Let npm wait for an approval

To approve each version before it is public, change `npm publish` to `npm stage publish` in the `npm` job, and allow
the trusted publisher only that (`--allow-stage-publish`). Each release then needs `npm stage list` and
`npm stage approve <id>`, or the **Staged Packages** tab on npmjs.com, with two-factor authentication. The job cannot
see a version that waits for approval, so running it again before the approval fails.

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
