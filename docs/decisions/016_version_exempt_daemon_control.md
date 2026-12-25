# 016: Version-Exempt ChatGPT Daemon Control

Status: Accepted

## Decision

`status` and `stop` are answered by the ChatGPT daemon whatever protocol version the client speaks.
`parseRequest` in `src/services/chatgpt/protocol.ts` checks the version of every other frame, before it
checks the `kind`, and skips the check for those two. Both frames carry `kind` and `version`, and `stop` an
optional `force`; neither may gain a field whose absence is not the safe reading.

Three rules follow from it.

**The mismatch refusal is worded from the daemon's side.** It is composed in `parseRequest`, crosses the
socket as an error reply, and is only ever read by the client that sent the frame, so it reads
`The running ChatGPT daemon speaks protocol N but this mini-edith speaks M`. Wording it from the writer's side
would tell readers that their own binary is the stale one.

**`mini-edith chatgpt stop` does not leave a daemon running when the daemon says no.** A refused stop frame
falls back to `stopHeldDaemon` in `src/services/chatgpt/launcher.ts`, which reads `owner.json` from the
profile lock the serving process holds for its whole life and sends that pid `SIGTERM`. The refusal is
printed first, then what was done about it. Nothing the lock does not name is ever signalled.

**`SIGTERM`, never `SIGKILL`.** `serve` handles it exactly as Ctrl-C, so the browser closes and the same
lock is released. A kill would strand both, and the next `serve` would contend with a lock whose owner
is gone.

## Rationale

A version gate over every frame has a cycle in it. A daemon that refuses every frame from a newer client
names `mini-edith chatgpt stop && mini-edith chatgpt serve` as the cure, but `stop` is a frame, so the same
check refuses the cure. The daemon could then be neither inspected nor stopped, and `serve` would spend its
whole start budget on a child that cannot take the profile lock.

Exempting the two control frames is safe for a reason that is not merely pragmatic: the gate exists so a
field cannot be read across releases under a changed meaning, and these two frames have no field that could
change one. That is what the freeze protects.

The gate stays in front of the `kind` check for everything else. Validating `kind` first would answer a
frame invented by a later release with `Unknown ChatGPT request: <name>`, which describes the symptom
and hides the cause; the version mismatch is the more useful of the two truths, and it is the one that
names a remedy.

Two alternatives were rejected. Making `status` report a mismatched daemon as a result rather than an
error would have to invent values for `browserOpen`, `signedIn`, and `busy` — the exact confusion
decision 013 exists to prevent, where a plausible false field sends a reader looking for a window that
is not there. A daemon that cannot answer those questions should say so and say why. Handshaking the
version on connect, rather than per frame, is a larger protocol change that would still need these two
frames answerable outside it, so it buys nothing this does not.

The fallback signal reads the profile lock rather than searching the process table, because the lock is
the one place a serving daemon has already recorded its identity, and decision 007 makes that record
authoritative for exactly this profile. Matching on a command line could reach a process that never held
the session.

## Consequences

`StatusRequest` and `StopRequest` are frozen. A future need to parameterize either, such as a status that
selects a field, must be a new frame kind under the gate.

`profileLockDirectory` and `readLockOwner` are exported from `src/core/session/lock.ts`, so the
`${profile}.lock` convention has one spelling shared by `src/browser/chatgpt.ts` and the reader in
`src/services/chatgpt/launcher.ts`. `readLockOwner` is advisory and proves nothing about liveness;
`stopHeldDaemon` learns the process is gone from `ESRCH` and reports it as an outcome rather than a failure.

`mini-edith chatgpt stop` can terminate a process that is not answering its socket in the expected way.
It is still the command the user explicitly ran to stop that session, it signals only the pid the
ChatGPT profile lock names, and it prints the pid it signalled, so nothing happens silently.
