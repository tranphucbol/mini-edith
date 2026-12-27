# Install

## Requirements

- macOS for `import-session` and `gemini auth`'s cookie check; the rest is developed and tested on macOS only
- [Node.js](https://nodejs.org) 22.13 or newer to run it, and [Bun](https://bun.sh) 1.4 or newer to build it
- A ChatGPT account for `mini-edith chatgpt`, a Google account for `mini-edith gemini`, and a Perplexity
  account for `mini-edith perplexity`

## Clone, build, and link

```sh
git clone https://github.com/tranphucbol/mini-edith.git
cd mini-edith
bun install
bunx playwright install chromium
bun run build
bun link
mini-edith --version
```

`bunx playwright install chromium` downloads the browser the daemons use. `bun link` puts `mini-edith` in Bun's
`bin` folder, `~/.bun/bin` by default, which must be on your `PATH`. The link points at this checkout, so keep
the checkout. Without the link, `node dist/mini-edith.js <args>` is the same command.

To update, stop the daemons, then pull and build again:

```sh
mini-edith chatgpt stop
mini-edith gemini stop
mini-edith perplexity stop
git pull
bun install
bunx playwright install chromium
bun run build
```

## Sign in

ChatGPT, Gemini, and Perplexity each have their own browser profile, and each you use needs one sign-in:

```sh
mini-edith chatgpt serve
mini-edith gemini auth
mini-edith gemini serve
mini-edith perplexity auth
mini-edith perplexity serve
```

`chatgpt serve` opens a window to sign in when the profile has no session, and hides it once you are in. Google
refuses sign-in in that window, because the browser is automated; if your ChatGPT account uses Google, sign in with
your everyday browser and [import that session](chatgpt.md). `gemini auth` opens an ordinary window that Google
accepts; see [Gemini](gemini.md). `perplexity auth` works the same way; read what Perplexity's terms say about
automatic access in [Perplexity](perplexity.md) first.

`mini-edith <area> status` reports `signedIn=true` when the area is ready.

## Install the agent skill

The skill in `skills/mini-edith` teaches a coding agent when to use which command. Link it into the agent's skill
folder, for the agents you use, from the checkout, and restart the agent:

```sh
ln -s "$PWD/skills/mini-edith" ~/.claude/skills/mini-edith
ln -s "$PWD/skills/mini-edith" ~/.codex/skills/mini-edith
ln -s "$PWD/skills/mini-edith" ~/.config/opencode/skills/mini-edith
```

## Uninstall

Run `mini-edith <area> stop` for each area you use, then `bun unlink` in the checkout. Delete
`~/.local/share/mini-edith` as well to remove the profiles, sessions, and saved jobs.
