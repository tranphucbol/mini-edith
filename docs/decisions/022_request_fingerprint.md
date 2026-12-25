# 022: Request Fingerprint

Status: Accepted; extends 004 (user settings)

## Decision

The one request mini-edith sends itself, the credential-free image download of decision 023, says that it
comes from mini-edith: its `User-Agent` and `X-Mini-Edith-Client` are `mini-edith/<version>`.

- **One source.** `src/core/http/fingerprint.ts` builds the headers from the version and the setting.
- **Pages are never tagged.** ChatGPT, Gemini, and sign-in are pages the browser opens. Nothing is set on the
  persistent context: no `userAgent` launch option and no `extraHTTPHeaders`.
- **On by default.** `fingerprint: false` in the settings file turns it off.
- **Nothing personal.** It names mini-edith and its version only; never the user or the host.

## Rationale

A tool that fetches on its own should not pass for a person's browser. Keeping the tag off pages keeps sign-in
and the Cloudflare check (decision 018) exactly as they are.

## Consequences

`test/core/http/fingerprint.test.ts` fails if a file starts sending requests without being listed, if a sender
stops merging the fingerprint, or if the browser context gains a `userAgent` or `extraHTTPHeaders`.
