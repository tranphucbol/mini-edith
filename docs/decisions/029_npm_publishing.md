# 029: npm publishing

Status: Accepted

## Decision

After the GitHub Release is public, the `npm` job in `.github/workflows/release.yml` publishes the same archive to the
npm registry as `mini-edith`.

- **The released archive, unchanged.** The job takes the archive the build job made and tested, compares its SHA-256,
  and passes the file to `npm publish`. Both places therefore hold the same bytes.
- **No npm token.** npm [trusts the workflow](https://docs.npmjs.com/trusted-publishers) by the identity GitHub gives
  the job, and `id-token: write` is that job's only right. It runs no code of the repository or of its dependencies.
- **Never from a checkout.** `package.json` stays `private`, which makes npm refuse whatever the options.
  `scripts/release.sh pack` removes the field in the archive only.
- **The first version is published by hand.** npm accepts a trusted publisher only for a package that exists. Until
  then the job ends with a notice.
- **A look before publishing.** The same version with the same SHA-512 is success, and with other content an error.
  Only npm's own "Not found" answer counts as a missing package; any other failure ends the job.
- **After the release.** The job only reads the finished archive, so a failure leaves the GitHub Release as it is, and
  the job can be run again alone.

## Rationale

A `prepublishOnly` script that fails would also stop a publish from a checkout, but npm skips it under
`ignore-scripts`, which some users set for safety.

npm can also hold a version until the maintainer approves it, with `npm stage publish`. Direct publishing keeps a
release to one step: the tag. [Cut a release](../guide/releasing.md#let-npm-wait-for-an-approval) says how to change.

## Consequences

A version on npm is public and practically permanent: its number can never be used again, and removing it is
restricted. Trusted publishing adds a provenance statement; the version published by hand has none.

After the first publish, the branch for a missing package is removed from the job, so that a wrong "Not found" cannot
pass for success.
