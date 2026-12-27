# Configuration and output

The settings file, and the flags that shape what a command prints.

## Configuration

mini-edith reads an optional settings file before every command. It resolves the path from `MINI_EDITH_CONFIG`,
then `$XDG_CONFIG_HOME/mini-edith.jsonc`, then `~/.config/mini-edith.jsonc`, and does nothing if none of those
exist. The file is JSON with `//` and `/* */` comments and trailing commas allowed:

```jsonc
{
  // Where debug records go without passing --debug on every command: "none", "direct", "file", "both".
  "debug": "none",
  // How much is recorded: "error", "warn", "info", "debug" (the default), or "trace".
  "debugLevel": "debug",
  // Open the profiles with a browser of your own instead of the Chromium Playwright installs.
  "browser": { "channel": "chrome" },
  // Name mini-edith and its version in the requests it sends itself; on when omitted.
  "fingerprint": true,
}
```

All four keys are optional. A file that fails to parse, has an unknown key, or has a wrong value fails the command,
naming the file and the key. An explicit `--debug` or `--debug-level` always overrides the file.

The `browser` block chooses the binary that opens every persistent profile, and nothing else about the launch. Set
exactly one of `channel` — one of `chromium`, `chrome`, `chrome-beta`, `chrome-dev`, `chrome-canary`, `msedge`,
`msedge-beta`, `msedge-dev`, or `msedge-canary` — or `executablePath`, an absolute path, a `~` path, or a path
relative to the settings file, naming the binary itself. On macOS that is the file inside the bundle, as
`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, not the `.app` directory. Profiles are compatible in
both directions, so switching needs no reset. See
[decision 010](../decisions/010_configured_browser_binary.md).

`MINI_EDITH_DATA_HOME` moves the data root; see [Where mini-edith keeps its
state](safety.md#where-mini-edith-keeps-its-state). mini-edith never writes the settings file, and it holds no
credential.

## Control the output

Add `--json` to status, list, and prompt commands for machine-readable output. Use `--columns` with a
comma-separated list to select and order table fields.

Add `--debug` to any command to print the latency of its steps to standard error. Normal output on standard output
is unchanged, so it can still be redirected or piped. `--debug` takes an optional mode: `none` records nothing,
`direct` (what a bare `--debug` means) writes to standard error, `file` writes to `debug.log` under the data root,
and `both` does each. The log stamps every line in UTC with an eight-character trace id, brackets each run with
the version, the command, and its outcome, and rotates to `debug.log.1` once past 5 MiB. A log that cannot be
written warns once and never fails the command.

`--debug-level` says how much is recorded: `error`, `warn`, `info`, `debug` (the default), or `trace`. A field
holding a URL is reduced to its origin and path, and no prompt, answer, or token reaches either destination.

```sh
mini-edith chatgpt list --debug
mini-edith gemini status --debug=file --debug-level=trace
mini-edith chatgpt serve --foreground --debug
```

The daemons do the browser work, so their steps show in `serve --foreground --debug`, not in the client's output.
