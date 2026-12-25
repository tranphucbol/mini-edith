# 009: Debug Channel Modes and Records

Status: Accepted

## Decision

`--debug` names a channel. A mode says where records go — `none`, `direct`, `file`, `both` — and a level says
how much is recorded — `error`, `warn`, `info`, `debug`, `trace`, defaulting to `debug`. `--debug` alone means
`--debug=direct`. A boolean value is rejected, because it cannot say which of the four modes was intended.

`Logger` has one method, `log(record: LogRecord)`, taking `{ level, message, fields?, durationMs? }`. A timing
is a record with a `durationMs`, and every sink shares the formatter `renderRecord`.

The file mode appends to `debug.log` under the data root, mode `0600`. One invocation is one bracket: a start line
naming the version and command, its records, and an end line naming the outcome and the total. Every line carries an
eight-hex trace id and a timestamp in UTC. The file rotates to `debug.log.1` once past 5 MiB, and a sink that
cannot write warns once and never fails the command.

A record's `message` is a static string. Anything variable belongs in `fields`, whose values are primitives
capped at 120 characters, with any field named `url` or `*Url` reduced to origin and path. An ESLint
`no-restricted-syntax` rule rejects a template literal or a `+` concatenation in the `message` position, and
`test/core/debug-guard.test.ts` fails if that rule is removed.

## Rationale

Standard error is the right output for watching a command run and the wrong one for a failure that cannot be
reproduced on demand, which wants a file, a trace id, and a timestamp.

The secrecy rule is why `message` is static. The values in flight are prompts, answers, cookies, and tokens. A
free-form message is one interpolation away from writing any of them to a file that outlives the process.

Synchronous writes are deliberate: a debug log exists to survive the crash it is describing.

## Consequences

File mode is silent on standard error unless the log cannot be written. A new record either names its data in
`fields` or does not lint. The file names the command and never its operands, so prompt text does not reach it.
