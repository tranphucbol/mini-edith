# 003: XDG Data Layout

Status: Accepted

## Decision

Keep every mini-edith-owned runtime artifact under one data root, resolved highest precedence first as
`MINI_EDITH_DATA_HOME` used as the root itself, `XDG_DATA_HOME` joined with `mini-edith`, then
`~/.local/share/mini-edith`. A blank value in either variable is ignored. `resolveDataRoot` in
`src/core/data-root.ts` is the only resolver.

Only `MINI_EDITH_*` variables, the XDG base directories, and mini-edith's own settings file configure it. It
creates no Keychain item. No other tool's configuration can therefore point it at a profile, socket, or lock
it does not own.

```
$XDG_DATA_HOME/mini-edith       (default ~/.local/share/mini-edith, mode 0700)
├── chatgpt-browser/            Chromium persistent profile, with chatgpt-browser.lock/ beside it
├── chatgpt.sock                daemon socket, mode 0600
├── chatgpt.log                 background daemon output
├── chatgpt-sessions.json       named sessions, mode 0600
├── chatgpt-jobs/               prompt jobs, mode 0700 with 0600 files
├── gemini-browser/, gemini.sock, gemini.log, gemini-sessions.json, gemini-jobs/
├── perplexity-browser/, perplexity.sock, perplexity.log, perplexity-sessions.json, perplexity-jobs/
└── debug.log                   only in a file debug mode, mode 0600
```

## Rationale

XDG defines the cache directory as data a program can regenerate at will. The Chromium profiles hold
interactive sign-in cookies that cost a manual login to rebuild, which makes them state, not cache.

## Consequences

`Config` carries every path resolved and absolute, so the daemon and its client cannot disagree about one.
Deleting the data root clears everything mini-edith persisted.
