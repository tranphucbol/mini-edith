# 004: User Settings File

Status: Accepted

## Decision

Read an optional settings file, resolved by `resolveSettingsPath` in `src/core/settings.ts` from
`MINI_EDITH_CONFIG`, then `$XDG_CONFIG_HOME/mini-edith.jsonc`, then `~/.config/mini-edith.jsonc`, with four
keys: `debug` and `debugLevel` (decision 009), `browser` (decision 010), and `fingerprint` (decision 022).

The file is JSONC, read through a small comment and trailing-comma stripper (`parseJsonc`) feeding
`JSON.parse`, so it needs no dependency. A missing file yields the defaults. A malformed file, an unknown key,
or a wrong value throws, naming the resolved file path and the offending key. An explicit `--debug` or
`--debug-level` always wins over the file.

## Rationale

A settings file is edited by hand and rarely re-read afterward. Naming the file and the key in every
validation error, rather than falling back to a default, turns a typo into an immediate, actionable failure.

## Consequences

The settings file is read-only input: mini-edith never writes it, and it never holds a credential.
