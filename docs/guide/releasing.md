# Cut a release

For the maintainer. A pushed tag `vX.Y.Z` runs the checks, publishes the release, and then publishes the same archive
to npm; see decisions [028](../decisions/028_github_releases.md) and [029](../decisions/029_npm_publishing.md). npm
needs [a first version by hand](#the-first-version-on-npm) before that.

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
   file, then the commit subjects since the previous tag; `gh release edit v0.2.0` changes them. The `npm` job says
   in its annotations whether it published.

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
  [below](#let-the-workflow-publish-later-versions). npm answers may be five minutes old, so wait that long after a
  publish.

## The first version on npm

npm lets a workflow publish only a package that exists, so the first version is published by hand, from the released
archive and never from a checkout. You need an [npm account](https://www.npmjs.com/signup) with two-factor
authentication; npm shows its user name and email address to everyone. The public data of the version also names the
folder the archive was in, so use one outside your home folder:

```sh
cd "$(mktemp -d /tmp/mini-edith.XXXXXX)"
curl -fLO https://github.com/tranphucbol/mini-edith/releases/download/v0.2.0/mini-edith-0.2.0.tgz
curl -fLO https://github.com/tranphucbol/mini-edith/releases/download/v0.2.0/mini-edith-0.2.0.tgz.sha256
shasum -a 256 -c mini-edith-0.2.0.tgz.sha256
npm publish ./mini-edith-0.2.0.tgz --dry-run --registry https://registry.npmjs.org/
```

Go on only if `shasum` says `OK` and the listed files are right. The version cannot be replaced, and its number can
never be used again:

```sh
npm login --registry https://registry.npmjs.org/
npm whoami --registry https://registry.npmjs.org/
npm publish ./mini-edith-0.2.0.tgz --access public --ignore-scripts --registry https://registry.npmjs.org/
npm logout --registry https://registry.npmjs.org/
```

If npm refuses the name, nothing was published.

Then run the `npm` job of that release again after five minutes. It must report that npm has this archive already.
After that, change on `master`:

- in [Install](install.md) and the README, offer `npm install -g mini-edith`;
- in `.github/workflows/release.yml`, remove the branch that ends the job when the package is missing, and its test in
  `test/release/release.test.ts`.

## Let the workflow publish later versions

Do this just before the next release: npm drops a new trusted publisher that has not published within two days. With
npm 11.15 or newer, signed in as above:

```sh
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
