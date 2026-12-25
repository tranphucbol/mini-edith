# 006: Scoped Help

Status: Accepted

## Decision

`--help` answers at the scope it was asked at.

- `mini-edith`, `mini-edith help`, and `mini-edith --help` print the overview: how an invocation is shaped,
  one line per area, the sign-in commands, the global options, the settings file, and the environment
  variables.
- `mini-edith <area> --help`, `mini-edith <area> help`, and `mini-edith help <area>` print every command in
  that area.
- `mini-edith <area> <command> --help`, `mini-edith <area> help <command>`, and
  `mini-edith help <area> <command>` print that one command's usage. A trailing subcommand narrows further
  when a command has several usage lines.

An unknown area fails with the same `Unknown command: <area>` error dispatch raises. An unknown command inside
a known area falls back to that area's help, as does an inherited property name such as `constructor`. All of
it is generated from the registry, so every page answers before the configuration or the settings file is
touched.

A scoped page lists only the options its own commands accept. `CommandDefinition.output: false` marks a
command that returns `handled`, and such a command rejects `--json` and `--columns` with `Unknown option(s)`.

## Rationale

The more precisely a reader asks, the less they should have to read. Failing on an unknown area rather than
falling back to the overview keeps a typo visible.

## Consequences

`test/cli/global.test.ts` pins the overview byte for byte. `test/cli/help.test.ts` pins the area and command
pages, every spelling that resolves to each, and the commands that carry `output: false`.
