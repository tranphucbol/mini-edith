# 008: Bundled Chromium Browser

Status: Accepted, amended by decision 010

## Decision

Launch the persistent profiles with the Chromium that Playwright provisions. Pin no browser channel in code.

## Rationale

Playwright puts `--password-store=basic` and `--use-mock-keychain` in its default switches and applies them to
every Chromium-family channel, so branded Chrome under Playwright does not use the macOS Keychain for the cookie
jar either. A hardcoded `channel: "chrome"` would demand a browser no installation step provides, to obtain
behavior that is already identical. Measured: a profile opens in both directions between
Chrome and the bundled Chromium with no new sign-in.

## Consequences

A host needs only `playwright install chromium`. Decision 010 lets the settings file name another browser;
without that block, the launch passes Playwright no browser option at all.
