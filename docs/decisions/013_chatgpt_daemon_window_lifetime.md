# 013: ChatGPT Daemon Window Lifetime

Status: Accepted

## Decision

The ChatGPT daemon does not outlive its browser window. `ChatGptBrowser.onWindowLost(listener)` is told when
a context emits `close` that mini-edith did not itself request, and `serve` wires that listener to
`daemon.stop()`. Closing the window is therefore a way to stop the session, equivalent to
`mini-edith chatgpt stop` or a signal.

A window closed by mini-edith is not a loss. `close()` records the context it is closing in `deliberateClose`
and the handler compares by identity, so `relaunch`'s close-then-open swap — which is how sign-in shows a
real window and hides it again — never stops the daemon.

Liveness and authentication are separate facts. `ChatGptSession.started(): Promise<boolean>` answers the
first, `StatusReply` and `DaemonProbe` report `browserOpen` beside `signedIn`, and `status` only asks
`signedIn()` when a window exists. Reaching a window that is gone throws one message that names the restart.

## Rationale

A daemon that keeps serving after its window is closed reports things that are each true in isolation and
wrong together:

- `serve` finds a socket that answers, says ChatGPT is already running, and points at a window for sign-in
  that does not exist. A probe only proves a socket answers.
- `status` with nothing but `running` and `signedIn` prints `running=true signedIn=false`, which is
  byte-identical to a live window on a signed-out profile.
- `prompt` is the only surface that tells the truth, because `ask` lets `requireContext()` propagate.

A reader following that output signs in, which cannot work, because the account is not the problem: the
profile still holds a valid session, and a restart comes up `signedIn=true` immediately. The close handler
nulls the context and releases the profile lock, so the browser layer knows from the first moment;
`onWindowLost` carries the fact to the process that needs it.

Stopping is preferred over silently relaunching. A human closing the window is a legible instruction, and
reopening a window someone just dismissed contradicts it. The lock is released by the same handler, so a
fresh `serve` starts cleanly with nothing to reconcile.

`browserOpen` is reported even though the lifecycle rule makes "daemon alive, no window" transient. A
socket answering is not evidence of a browser, an unexpected browser death may not always surface as a
`close` event, and a collapsed status turns a one-command restart into a misdiagnosis. `status` skipping
`signedIn()` when no window exists also stops it paying the composer timeout to learn what it already knows.

## Consequences

Closing the window is a documented way to stop the session, and a `serve` window closed by accident ends the
daemon rather than leaving a socket that answers for nothing. `serve` reports a lost window as a restart,
never as a sign-in.

`ChatGptSession` stays a port the daemon's tests satisfy with a plain object, and no test launches Chromium
to exercise queueing, framing, or status.
