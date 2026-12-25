# 005: Version Banner

Status: Accepted

## Decision

`mini-edith --version` prints exactly one line containing the version and nothing else. `mini-edith version`
prints the human banner:

```
mini-edith 0.1.0

Even Dead, I'm The Hero
```

## Rationale

The flag is the machine surface, which a script may compare byte for byte; the word is the human one. Version
reporting is a property of the executable, not of an area, so it lives in `src/cli/application.ts` beside
`help` rather than in the registry.

## Consequences

`version` is matched on the first argument alone, so trailing arguments still print the banner. Both answer
before the settings file or the configuration is read.
