# Install

## Requirements

- macOS for `import-session` and `gemini auth`'s cookie check; the rest is developed and tested on macOS only
- [Node.js](https://nodejs.org) 22.13 or newer, which brings npm
- A ChatGPT account for `mini-edith chatgpt`, a Google account for `mini-edith gemini`, and a Perplexity
  account for `mini-edith perplexity`

## Install a release

From [npm](https://www.npmjs.com/package/mini-edith):

```sh
npm install -g mini-edith
mini-edith --version
```

The [Releases page](https://github.com/tranphucbol/mini-edith/releases) has the same archive for each version, and npm
installs it from its address too:

```sh
npm install -g https://github.com/tranphucbol/mini-edith/releases/download/v0.2.0/mini-edith-0.2.0.tgz
```

To compare that archive with its SHA-256 file first, download both and install the file:

```sh
curl -fLO https://github.com/tranphucbol/mini-edith/releases/download/v0.2.0/mini-edith-0.2.0.tgz
curl -fLO https://github.com/tranphucbol/mini-edith/releases/download/v0.2.0/mini-edith-0.2.0.tgz.sha256
shasum -a 256 -c mini-edith-0.2.0.tgz.sha256
npm install -g ./mini-edith-0.2.0.tgz
```

To update, stop the daemons with `mini-edith <area> stop`, install the newer version the same way, and download the
browser again.

## Download the browser

The daemons use the Chromium that belongs to mini-edith's own version of Playwright. After installing a release:

```sh
node "$(npm root -g)/mini-edith/node_modules/playwright/cli.js" install chromium
```

`npx playwright install` would fetch the browser of whichever Playwright is newest, which mini-edith does not find. In
a checkout the command is `bunx playwright install chromium`.

## Build from source

This also needs [Bun](https://bun.sh) 1.4 or newer:

```sh
git clone https://github.com/tranphucbol/mini-edith.git
cd mini-edith
bun install
bunx playwright install chromium
bun run build
bun link
mini-edith --version
```

`bun link` puts `mini-edith` in Bun's `bin` folder, `~/.bun/bin` by default, which must be on your `PATH`. The link
points at this checkout, so keep the checkout. Without the link, `node dist/mini-edith.js <args>` is the same command.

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
folder, for the agents you use, and restart the agent. From a checkout, set `skill` to `"$PWD/skills/mini-edith"`
instead:

```sh
skill="$(npm root -g)/mini-edith/skills/mini-edith"
ln -s "$skill" ~/.claude/skills/mini-edith
ln -s "$skill" ~/.codex/skills/mini-edith
ln -s "$skill" ~/.config/opencode/skills/mini-edith
```

## Uninstall

Run `mini-edith <area> stop` for each area you use, then `npm uninstall -g mini-edith`, or `bun unlink` in a
checkout. Delete
`~/.local/share/mini-edith` as well to remove the profiles, sessions, and saved jobs.
