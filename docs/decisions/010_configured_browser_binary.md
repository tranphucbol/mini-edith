# 010: Configured Browser Binary

Status: Accepted

## Decision

Let the settings file name the browser that opens the persistent profiles, through a `browser` block holding
exactly one of `channel` or `executablePath`:

```jsonc
{
  "browser": { "channel": "chrome" },
}
```

`Config.browser` carries those keys, empty unless the file names one, and the launch spreads it into
`launchPersistentContext`. An installation with no settings file launches the Chromium Playwright provisions,
as decision 008 chose. The block holds the binary and nothing else: no `args`, no `headless`.

## Rationale

Which browser a host prefers is a property of the machine, and a setting is where such a fact belongs.
`channel` is the short form for a browser installed where Playwright already looks; `executablePath` works for a
browser anywhere else. They are mutually exclusive because Playwright ignores a channel once an executable is
given, so accepting both would silently drop one.

`channel` is validated against the Chromium family, since the launcher is `chromium.launchPersistentContext`.
`executablePath` is checked for existence at load, and a path ending in `.app` is refused by name: a macOS
bundle is a directory, so it would pass the check and then fail inside Playwright with a message naming neither
the file nor the key.

## Consequences

Profiles stay compatible in both directions, so switching this setting needs no reset, and the lock of decision
007 guards the profile whatever binary opens it.
