# mini-edith

ChatGPT, Gemini, and Perplexity from the terminal, using the accounts you are already signed in to.

```sh
mini-edith chatgpt prompt "what is the latest stable Bun version"
mini-edith chatgpt image "a red origami crane on a white background" --out crane.png
mini-edith gemini prompt "summarise this log" --file app.log
mini-edith perplexity prompt "what is the latest Node.js LTS release"
```

Each service has a small background daemon that holds one signed-in browser. Commands talk to it over a
private local socket, so a prompt does not start a browser and a long turn keeps running when your terminal does not.
There is no API key and no server.

## Quick start

You need macOS and [Node.js](https://nodejs.org) 22.13 or newer.

```sh
npm install -g https://github.com/tranphucbol/mini-edith/releases/download/v0.2.0/mini-edith-0.2.0.tgz
node "$(npm root -g)/mini-edith/node_modules/playwright/cli.js" install chromium

mini-edith chatgpt serve     # opens a window to sign in the first time
mini-edith gemini auth       # opens an ordinary window to sign in to Google
mini-edith gemini serve
mini-edith perplexity auth   # opens an ordinary window to sign in to Perplexity
mini-edith perplexity serve

mini-edith chatgpt prompt "hello"
```

[Install](docs/guide/install.md) explains each step, and how to build from source with [Bun](https://bun.sh).

## What it does

- Prompt ChatGPT with web search on and its citations resolved to a `Sources:` block.
- Generate images through ChatGPT, and save the images and drawings an answer shows.
- Prompt Gemini with a chosen model, and require a Search-grounded answer with `--search`.
- Ask Perplexity in Search mode, with its numbered sources, headless.
- Attach files with `--file`, continue a thread with `--continue`, and keep several apart with `--session <name>`.
- List and read conversations, including ones you started in the browser.
- Run any prompt as a job with `--async`, and read it later with `job <id> --wait`.
- Transcribe a recording with Gemini and summarize it with ChatGPT through the bundled agent skill.

`mini-edith --help` lists the areas, `mini-edith chatgpt --help` one area's commands, and
`mini-edith chatgpt prompt --help` one command. Add `--json` for machine-readable output.

## Documentation

- [Install](docs/guide/install.md): requirements, sign-in, and the agent skill
- [ChatGPT](docs/guide/chatgpt.md): prompts, images, files, sessions, and session import
- [Gemini](docs/guide/gemini.md): sign-in, models, files, Search, and recordings
- [Perplexity](docs/guide/perplexity.md): its terms, sign-in, sources, files, and allowance
- [Prompt jobs](docs/guide/assistant-jobs.md): `--async`, `job`, `jobs`, and `cancel`
- [Configuration and output](docs/guide/configuration.md): the settings file, `--json`, and `--debug`
- [Safety and where state lives](docs/guide/safety.md): what is sent, what is written, and where
- [Cut a release](docs/guide/releasing.md), for the maintainer
- [Decision records](docs/decisions/README.md)

Contributors and coding agents: read [AGENTS.md](AGENTS.md).

Automating the ChatGPT, Gemini, and Perplexity web interfaces may conflict with their terms of use and can lead to
rate limits or account restrictions. Perplexity's terms restrict automatic access, and Perplexity can suspend an
account for it. Use it for your own interactive work, not for unattended bulk jobs.

## License

[MIT](LICENSE)
