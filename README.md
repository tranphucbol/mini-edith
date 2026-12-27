# mini-edith

ChatGPT and Gemini from the terminal, using the accounts you are already signed in to.

```sh
mini-edith chatgpt prompt "what is the latest stable Bun version"
mini-edith chatgpt image "a red origami crane on a white background" --out crane.png
mini-edith gemini prompt "summarise this log" --file app.log
```

Each service has a small background daemon that holds one signed-in browser window. Commands talk to it over a
private local socket, so a prompt does not start a browser and a long turn keeps running when your terminal does not.
There is no API key and no server.

## Quick start

You need macOS, [Node.js](https://nodejs.org) 22.13 or newer, and [Bun](https://bun.sh) 1.4 or newer.

```sh
git clone https://github.com/tranphucbol/mini-edith.git
cd mini-edith
bun install
bunx playwright install chromium
bun run build
bun link

mini-edith chatgpt serve     # opens a window to sign in the first time
mini-edith gemini auth       # opens an ordinary window to sign in to Google
mini-edith gemini serve

mini-edith chatgpt prompt "hello"
```

[Install](docs/guide/install.md) explains each step.

## What it does

- Prompt ChatGPT with web search on and its citations resolved to a `Sources:` block.
- Generate images through ChatGPT, and save the images and drawings an answer shows.
- Prompt Gemini with a chosen model, and require a Search-grounded answer with `--search`.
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
- [Prompt jobs](docs/guide/assistant-jobs.md): `--async`, `job`, `jobs`, and `cancel`
- [Configuration and output](docs/guide/configuration.md): the settings file, `--json`, and `--debug`
- [Safety and where state lives](docs/guide/safety.md): what is sent, what is written, and where
- [Decision records](docs/decisions/README.md)

Contributors and coding agents: read [AGENTS.md](AGENTS.md).

Automating the ChatGPT and Gemini web interfaces may conflict with their terms of use and can lead to rate limits or
account restrictions. Use it for your own interactive work, not for unattended bulk jobs.

## License

[MIT](LICENSE)
