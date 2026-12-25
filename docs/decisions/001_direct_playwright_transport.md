# 001: Direct Playwright Transport

Status: Accepted

## Decision

Import the Playwright TypeScript library directly instead of delegating browser control to `playwright-cli`.

Keep Playwright external to the application bundle and declare it as a runtime dependency. Install its
Chromium binary separately. Run mini-edith under Node.js; Bun remains the test and build tool because its
Node HTTP compatibility layer does not provide absolute response URLs required by Playwright's cookie
handling.

## Rationale

Direct integration removes an external session protocol, generated source strings, and dependency on a
separately installed CLI while preserving the profile's cookies and local storage.

## Consequences

An installation must run `playwright install chromium` once. During development, `bun run dev -- <args>`
builds and then runs the bundle under Node.
