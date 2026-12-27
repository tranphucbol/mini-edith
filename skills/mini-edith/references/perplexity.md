# Perplexity

Use this guide only when the user explicitly asks to query Perplexity through mini-edith, or to read back or list a
Perplexity conversation. It drives the website on the user's own account. Perplexity's terms restrict automatic
access and the account can be suspended for it, so send only what the user asked for: one prompt at a time, no
loops, and no sweeping through old conversations.

## Commands

```sh
mini-edith perplexity auth [--refresh]
mini-edith perplexity serve
mini-edith perplexity status
mini-edith perplexity models
mini-edith perplexity usage
mini-edith perplexity prompt "<text>" [--model <name>] [--file <path>]... [--search] [--session <name>] [--new] [--continue[=<id>]] [--timeout 300] [--async] [--json]
mini-edith perplexity job <job-id> [--wait] [--timeout 300] [--json]
mini-edith perplexity jobs [--limit 20]
mini-edith perplexity cancel <job-id>
mini-edith perplexity sessions
mini-edith perplexity list [--limit 20]
mini-edith perplexity read <conversation-id> | mini-edith perplexity read --session <name>
mini-edith perplexity stop [--force]
mini-edith perplexity profiles
mini-edith perplexity import-session --from <chrome|brave|edge|chromium> [--profile <name>] [--dir <path>] --confirm
```

`serve` starts the daemon in the background; it owns `<data root>/perplexity-browser` and runs headless. `status`
shows `headless=false` when a bot check at the start made it open a window out of view; that is not a fault. If `status` reports
`signedIn=false`, ask the user to run `mini-edith perplexity stop && mini-edith perplexity auth` and to sign in themselves.
`challenged=true` means Perplexity shows a bot check: stop, and ask the user to pass it with
`mini-edith perplexity stop && mini-edith perplexity auth --refresh`. Never retry against a bot check.

Prefer `auth` over `import-session`, which shares one session between two browsers. Use the import only when the
user asks for it.

## Prompting

`[n]` in the answer is source `n` of `Sources:`, and `--json` returns them as `sources`. Repeat the sources with
the answer. `no source` or `(no web address)` beside a number means that there is no page to cite for it; never
invent one. `Sources: none` means that the answer names none; say so. `--search` makes such an answer fail with
`PERPLEXITY_NOT_GROUNDED`, which names the conversation holding it.

Ask for code in a code block. Perplexity removes `[1]` from plain text when it stands for no source, so `x[1]` can come
back as `x`.

Without `--model` the account's own choice is used. `--model` has not been tried on the live site yet; say so
when you use it. Read `models` before naming one, and check `usage` before a
series of prompts. `PERPLEXITY_LIMIT_REACHED` means that the allowance is used up; report it instead of retrying.

A prompt has at most 40,000 characters; attach longer text with `--file`. An error that says `Nothing was sent` can
be rerun. After `The prompt may have been sent` or `The prompt was sent`, read the conversation it names, or the
newest one of `mini-edith perplexity list`, before sending the prompt again.

`--session`, `--new`, `--continue`, `--async`, `job`, `jobs`, `cancel`, and `stop --force` work as described for
[Gemini](gemini.md#prompt-jobs). Use follow-up flags only when the user asks to follow up. A conversation that last
ran in Computer or Deep Research cannot be continued.

While a prompt runs, `list`, `read`, `models`, `usage`, and `sessions` give up after 30 seconds; run them once it is
done. `list` reads at most 200 entries and notes on standard error when it stopped there.

`Perplexity's page may have changed: ...` means that mini-edith could not read a reply whole. Report it, do not send the
prompt again, and let the user open the conversation in Perplexity.

## Safety

- Send only text and files the user intends to disclose to Perplexity. Never include credentials, OTPs,
  access tokens, unrequested personal data, or raw production logs containing secrets. Text reaches
  Perplexity's suggestion service even when mini-edith then refuses to send it.
- A conversation and a conversation list are the account holder's own content. Report only what the user asked
  for.
- Do not open the Perplexity profile through another browser process, copy its cookies, or change how its headless
  browser presents itself.
