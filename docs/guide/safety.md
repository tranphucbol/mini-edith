# Safety and where state lives

## Safety boundaries

- **Prompts leave your machine.** Prompt text and attached files are sent to OpenAI, Google, or Perplexity and stored in the
  signed-in account. Never include credentials, OTPs, personal data, or production output that may contain secrets.
- **Nothing is deleted remotely.** `--archive` archives a ChatGPT conversation; no command deletes one.
- **Local writes are named by you.** `mini-edith chatgpt image` writes one file, at `--out`; `--images <dir>` writes
  an answer's images and drawings inside that directory only. An existing file is refused unless `--force` is given.
- **A saved drawing cannot run or load anything.** mini-edith writes its SVG file from a fixed list of shapes, text, and
  colours, with no script and no outside reference. See
  [decision 024](../decisions/024_chatgpt_answer_drawings.md).
- **Answer images are fetched without a credential,** only from `https://images.openai.com/static-rsc-…`, following
  no redirect. See [decision 023](../decisions/023_chatgpt_answer_images.md).
- **Importing a session needs `--confirm`,** because it asks macOS to unlock another browser's Keychain item and
  decrypts that browser's cookies. Only the cookies of the one service are read, for Perplexity only its session cookie, and
  no command or log prints a cookie. See [decision 017](../decisions/017_imported_chatgpt_sessions.md).
- **The browser is not disguised.** mini-edith does not spoof the user agent or hide automation. Automating these web
  interfaces may still trigger rate limits, challenges, or account restrictions. Perplexity's terms restrict automatic access,
  and Perplexity may suspend an account for it; see [Perplexity](perplexity.md).
- **Requests mini-edith sends itself name it** as `mini-edith/<version>`; pages the browser opens are never tagged.
  See [decision 022](../decisions/022_request_fingerprint.md).

## Where mini-edith keeps its state

Everything lives under one data root, `$XDG_DATA_HOME/mini-edith` and by default `~/.local/share/mini-edith`. Set
`MINI_EDITH_DATA_HOME` to move it.

| Path                                                                        | What it is                                             |
| --------------------------------------------------------------------------- | ------------------------------------------------------ |
| `chatgpt-browser/`, `gemini-browser/`, `perplexity-browser/`                | The signed-in browser profiles, each with a `.lock`    |
| `chatgpt.sock`, `gemini.sock`, `perplexity.sock`                            | The daemons' Unix sockets, mode `0600`                 |
| `chatgpt.log`, `gemini.log`, `perplexity.log`                               | Background daemon output                               |
| `chatgpt-sessions.json`, `gemini-sessions.json`, `perplexity-sessions.json` | Named sessions, mode `0600`                            |
| `chatgpt-jobs/`, `gemini-jobs/`, `perplexity-jobs/`                         | Prompts and answers of the newest 100 jobs, seven days |
| `debug.log`, `debug.log.1`                                                  | Only in a `file` or `both` debug mode, mode `0600`     |

A daemon holds its profile's lock while it runs. Never open a profile with another browser process at the same time.
Deleting the data root signs mini-edith out and removes every saved job.
