# 007: Single-Writer Browser Profile

Status: Accepted

## Decision

A Chromium profile is a single-writer resource, enforced by a lock rather than by convention. Before a daemon,
a sign-in, or an import opens a persistent profile it claims `${profile}.lock`, a directory beside the profile
and never inside it, and it holds that claim until the browser closes.

Acquisition fails fast: a command that finds the profile held refuses immediately. A lock whose recorded owner
is no longer alive is reclaimed immediately; a live owner is never displaced by age, because a daemon holds its
lock for as long as it runs.

The cross-process claim lives in exactly one module, `src/core/session/lock.ts`. Releasing is ownership
checked: a process removes the lock directory only while it still carries the random identifier that process
wrote when it claimed it.

## Rationale

Two processes opening one user data directory race for one Chromium `SingletonLock` and can corrupt the
profile. Waiting was rejected: the holder is a daemon that may run for days, so a command that blocks silently
behind it is worse than one that refuses in a way the reader can act on.

## Consequences

- ChatGPT, Gemini, and Perplexity have separate profiles and so separate locks; one never blocks the other.
- A crashed daemon never blocks the next one.
- The lock is also the record of which process to signal when a daemon refuses `stop` (decision 016).
- An outside Playwright process takes no such lock. Stop the daemon before opening a profile by hand.
