# mini-edith Agent Guide

## Purpose

`mini-edith` is a Bun/TypeScript CLI that prompts ChatGPT, Gemini, and Perplexity through the signed-in web UIs.
Each area has a background daemon holding a Chromium on its own profile, `<data root>/<area>-browser`: headed for
ChatGPT and Gemini, headless for Perplexity (decision 027).

## Commands

Run `bun test`, `bun run typecheck`, `bun run lint`, `bun run format:check`, and `bun run build` after
changes. `bun run lint:fix` and `bun run format` apply the automatic fixes. Use `bun run dev -- <args>` so
Playwright runs under Node, not Bun, with `--debug` against a real account. Never commit `dist/`,
`node_modules/`, or browser profiles.

Development uses its own data root, so it never races the installed daemons for a profile lock:

```sh
MINI_EDITH_DATA_HOME="$HOME/.local/share/mini-edith-dev" bun run dev -- --debug <args>
```

## Guardrails

- Never print, log, or persist a cookie, token, prompt, or answer outside the files listed in [Where
  mini-edith keeps its state](docs/guide/safety.md#where-mini-edith-keeps-its-state). A log record's `message`
  is a static string; ESLint enforces it (decision 009).
- `import-session` requires `--confirm` and reads only the domains its `CookieImportTarget` names (decision 017).
- Create directories with mode `0700` and state files and sockets with `0600`.
- `src/core/http/openai-images.ts` is the only file that sends a request itself: GET, one origin and path prefix, no
  credential, no redirect (decision 023).
- Do not spoof the user agent, hide automation, or carry a Cloudflare clearance between browsers (decisions 011, 018).
- One process per profile. Stop the daemon before opening its profile by hand (decision 007).
- A prompt is sent once, and only while the composer holds all of it (decisions 025, 026, 027). An error after the
  click says that the prompt may have been sent; nothing resends it.
- Tests use throwaway data roots and never sign in, open a Keychain item, or send a prompt.

## Structure

Dependencies point downward: `cli/` parses and dispatches, `services/` holds protocols, daemons, clients, and parsers,
`browser/` drives the web UIs, and `core/` holds what every layer needs. ESLint fails on a value import from
`@/services/` or `@/cli/` inside `src/browser/` or `src/core/`, and from `@/cli/` inside `src/services/`. Use the `@/`
alias for an import that leaves the current directory's subtree, and `./` within it.

- `src/main.ts`: version, bootstrap, and top-level error printing
- `src/cli/{application,help,registry,args,types}.ts`: dispatch, help pages, the static tool registry, parsing
- `src/cli/commands/{chatgpt,gemini,perplexity}.ts`: each command's usage, validation, and output
- `src/cli/assistant-commands.ts`: the daemon, job, and session commands Gemini and Perplexity share
- `src/cli/{files,jobs,chatgpt-images}.ts`: `--file` reading, job output, `--images` saving
- `src/browser/{chatgpt,gemini,perplexity}.ts`: the held profile, composer driving, and in-page reads
- `src/browser/held-window.ts`: opening and placing the held browser of Gemini and Perplexity
- `src/browser/chatgpt-clearance.ts`: the plain, unautomated window for Cloudflare and Google sign-in
- `src/services/{chatgpt,gemini,perplexity}/`: socket protocol, daemon, client, launcher, and pure parsers
- `src/services/chatgpt/{drawings,markup,template-expression,drawing-svg}.ts`: finds the drawings ChatGPT's Markdown
  leaves out, evaluates their templates without `eval`, and writes allowlisted SVG files (decision 024)
- `src/services/assistant/`: named sessions, prompt jobs, and the job wait for every area, and the socket server and
  client Gemini and Perplexity share
- `src/core/session/`: the cross-process lock, the Keychain read, and the Chromium cookie import
- `src/core/{config,data-root,settings,debug,debug-file,errors,version}.ts` and `src/output.ts`
- `scripts/release.sh`, `.github/workflows/`: the checks on GitHub and the release a tag publishes (decisions 028, 029)
- `test/` mirrors `src/`; `skills/mini-edith/` is the agent skill

## Extending

A command is one entry in its area's adapter under `src/cli/commands/`; an area is one adapter and one entry in
`src/cli/registry.ts`. A new command needs a line on a guide page and in the skill reference. A frame that gains a
field bumps its area's protocol version; `status` and `stop` stay answerable at any version (decision 016). Parsers of
the web UIs' data are pure functions tested against recorded, sanitized fixtures.

Record a significant decision as a numbered file in `docs/decisions/` from `TEMPLATE.md`, taking the next free
number.
