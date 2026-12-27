---
name: mini-edith
description: Prompts ChatGPT with forced web search and resolved citations, generates images through ChatGPT, prompts Gemini with local files, asks Perplexity in Search mode with its sources, and reads back ChatGPT, Gemini, and Perplexity conversations through the signed-in web apps; transcribes recordings with Gemini and summarizes them with ChatGPT. Use when the user mentions mini-edith, asks to query ChatGPT through mini-edith or collect a cited current-web answer from ChatGPT, asks ChatGPT to generate or draw an image, asks to query Gemini, asks to query Perplexity, asks to list or read ChatGPT, Gemini, or Perplexity conversations, or asks to transcribe or summarize a recording.
---

# mini-edith

`mini-edith` runs ChatGPT, Gemini, and Perplexity turns from the terminal through the user's signed-in accounts. If the installed command may be newer than this guide, run `mini-edith <area> --help` for one area's commands, or `mini-edith <area> <command> --help` for one command's usage.

## Workflow

1. Read only the guide needed for the request before running commands:
   - [ChatGPT](references/chatgpt.md) when the user asks to query ChatGPT, wants its web-search citations, asks it to generate an image, or asks to read back or list ChatGPT conversations.
   - [Gemini](references/gemini.md) when the user asks to query Gemini, send it local files with a prompt, require a Search-grounded answer, or read back or list Gemini conversations.
   - [Perplexity](references/perplexity.md) when the user asks to query Perplexity, or read back or list Perplexity conversations.
   - [Audio transcripts](references/audio-transcript.md) when the user asks to transcribe a recording, or to summarize one or make notes from it.
2. Run `mini-edith <area> status`. If the daemon is not running, start it with `mini-edith <area> serve`, which returns once it answers. Leave it running; stop it only when the user asks.
3. Ask the user to sign in only when `status` reports `signedIn=false` or a command says so.
4. Add `--json` when you need to parse the output, and `--async` for a turn that may outlast your command timeout.

## Safety

- Prompt ChatGPT, Gemini, or Perplexity, generate an image, or transcribe a recording only when the user explicitly asks for it.
- A ChatGPT prompt sends the exact prompt text to OpenAI and, with no `--continue` and no `--session`, creates a new conversation in the signed-in account; `--continue`/`--continue=<id>` append to an existing one, and `--session <name>` continues that name's bound thread, both only when the user explicitly asks to follow up on a prior answer or to keep separate lines of work apart. Never include credentials, OTPs, unrequested personal data, or sensitive production output. Keep web search enabled unless the user explicitly asks for `--no-search`, and add `--archive` only when the user requests it.
- `chatgpt image` sends the prompt to OpenAI the same way and writes exactly one local file, at the `--out` path you were given or chose. Never point `--out` at an existing file, and pass `--force` only when the user asked to replace one. An image turn takes about forty seconds and blocks the next prompt; relay a refusal rather than silently rephrasing and retrying.
- `list`, `read`, and `sessions` send no prompt and are read-only, but they return the account holder's own conversation content. Read only the conversation the user asked about. `--images <dir>` on `chatgpt prompt`, `read`, or `job` saves an answer's web images and SVG drawings into that directory only.
- A Gemini prompt sends the prompt text and every `--file` to Google and creates history in the signed-in Google account; follow-up flags mean what they mean for ChatGPT. An audio transcript sends the recording to Google and its transcript to OpenAI. Send only what the user intends to disclose.
- A Perplexity prompt sends the prompt text and every `--file` to Perplexity and creates history in the signed-in account. Perplexity's terms restrict automatic access and the account can be suspended for it: one prompt at a time, no loops, and never retry against a bot check.
- Run `import-session` only when the user explicitly asks for it. It needs `--confirm`, because it decrypts another browser's cookies.
- Do not launch another browser against a mini-edith profile, copy its cookies, or add headless-evasion flags. The daemons own the profiles.
