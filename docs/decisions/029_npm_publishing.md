# 029: npm publishing

Status: Accepted

## Decision

After the GitHub Release is public, the `npm` job in `.github/workflows/release.yml` publishes the same archive to the
npm registry as `mini-edith`.

- **The released archive, unchanged.** The job takes the archive the build job made and tested, compares its SHA-256,
  and passes the file to `npm publish`. Both places therefore hold the same bytes.
- **No npm token.** npm [trusts the workflow](https://docs.npmjs.com/trusted-publishers) by the identity GitHub gives
  the job, and `id-token: write` is that job's only right. It runs no code of the repository or of its dependencies.
- **Never from a checkout.** `package.json` stays `private`, which makes npm refuse to publish it whatever the options;
  only a dry run still passes. `scripts/release.sh pack` removes the field in the archive only.
- **The first version was published by hand.** That was 0.2.0, from the archive of its GitHub Release. npm accepts a
  trusted publisher only for a package that exists. Staged publishing works for a new package too, but needs the
  maintainer's sign-in as well. The trusted publisher is added before the next release.
- **A look before publishing.** The same version with the same SHA-512 is success, and with other content an error.
  A missing package is an error, like any other answer without the package's list of versions.
- **After the release.** The job only reads the finished archive, so a failure leaves the GitHub Release as it is, and
  the job can be run again alone.

## Rationale

A `prepublishOnly` script that fails would also stop a publish from a checkout, but npm skips it under
`ignore-scripts`, which some users set for safety.

npm can also hold a version until the maintainer approves it, with `npm stage publish`. Direct publishing keeps a
release to one step: the tag. [Cut a release](../guide/releasing.md#let-npm-wait-for-an-approval) says how to change.

## Consequences

A version on npm is public and practically permanent: its number can never be used again, and removing it is
restricted. Trusted publishing adds a provenance statement; 0.2.0, published by hand, has none.

npm processes a version after it accepts it, and shows it only then. The job ends when npm has accepted the version, so
a green job does not prove that the version is public.
