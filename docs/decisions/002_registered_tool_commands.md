# 002: Registered Tool Commands

Status: Accepted

## Decision

Define each CLI area as a statically registered tool whose adapter owns its commands, usage, validation,
service invocation, result transformation, and default columns. The application runner handles global help
and version behavior, registry lookup, and output rendering. The CLI entry remains limited to
version/bootstrap wiring and top-level error formatting.

Add tools explicitly in `src/cli/registry.ts`. Do not discover modules dynamically or introduce a universal
service, response, or authentication abstraction.

## Rationale

Static command metadata allows help to be generated from the same ordered definitions used for dispatch, and
an area can change its validation or output without touching the other one.

## Consequences

Adding an area requires one adapter module and one explicit registry entry, without changes to `src/main.ts`
or `src/cli/application.ts`. Registry and command order are user-visible through generated help and must
remain stable.
