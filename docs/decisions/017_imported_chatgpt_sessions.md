# 017: Imported ChatGPT Sessions

Status: Accepted

## Decision

`mini-edith chatgpt import-session` copies an existing ChatGPT session out of another
Chromium-family browser's cookie jar into `<dataRoot>/chatgpt-browser`:

```sh
mini-edith chatgpt profiles [--from <brave|chrome|edge|chromium>] [--dir <user-data-dir>]
mini-edith chatgpt import-session --from <brave|chrome|edge|chromium> [--profile <name>]
                             [--dir <user-data-dir>] [--restart] --confirm
```

`profiles` surveys every installed browser and reports each profile with the two values the import takes
— the browser name and the profile name — plus whether that profile is signed in to ChatGPT. It is
**not** confirmed, because it decrypts nothing: a cookie's name and host are stored in plain text and
only its value is encrypted, so the presence of a session is answerable without opening a Keychain item
at all. Requiring a user to authorise a decryption in order to learn which profile to name would be the
wrong way round.

`--profile` names the profile as the browser's own switcher shows it — `Personal`, `Work` — resolved
through `Local State`'s `profile.info_cache` to the directory Chromium actually uses. Nobody knows they
are `Profile 2`, and an import that demanded the directory would be unusable. `--dir` overrides the
standard location for a non-standard install; it does not remove the need for `--from`, because the
safe-storage password that decrypts the jar is identified by the browser, not by the path.

The read lives in `src/core/session/chromium-profile.ts` and uses `keychain.ts`, the single place mini-edith
invokes `/usr/bin/security`. The write is `ChatGptBrowser.importSession`, which takes the profile lock, opens
a window **without navigating**, clears every cookie already on ChatGPT's domains, calls `addCookies`, and
closes. When the write fails, or the browser drops the session cookie it was given, the cookies that were there
before are put back and read again, and the error says whether that worked. The command adapter orchestrates and reports. Clearing first is what makes a second import replace a
broken jar: `addCookies` merges, so a leftover Playwright `cf_clearance` would otherwise survive and keep the
profile in Cloudflare's interstitial. The source `cf_clearance` is still not imported. The profile earns its
own in an ordinary, unautomated window of the same browser that the import opens afterwards. A clearance the
held window earns under Playwright is rejected on its next launch; decision 018 records the measurement.

**Only `chatgpt.com` and `openai.com` and their subdomains are imported.** Everything else in the source
jar is left behind, and so are `cf_clearance` and `_cfuvid`.

**macOS only.**

Without `--restart` the command refuses while the daemon holds the profile, with the lock contention
error. `--restart` opts in to stop, import, and serve as one step.

## Rationale

**Interactive sign-in inside mini-edith's own profile does not work, so this is not a shortcut.** `serve`
already opens a window and waits for a human, as decision 011 records. What defeats it is
the identity provider in front of ChatGPT: Google refuses OAuth in a browser it identifies as automated,
and the profile Playwright drives is identified as exactly that. The sign-in flow reaches the account
chooser and stops. There is no flag that fixes it inside mini-edith, and the alternatives — spoofing the user
agent, suppressing the automation flag — are the active evasion decision 011 explicitly declined. A
session created by hand in a browser the user already trusts, then carried across, gets a working
session without misrepresenting anything to anyone.

**The domain allowlist is the difference between a feature and an exfiltration primitive.** An import
scoped to "whatever the source jar holds" would be a command that decrypts a user's entire browser
cookie store on request. Scoping it to the two registrable domains ChatGPT actually uses means the
capability is exactly as large as its purpose. `openai.com` is required alongside `chatgpt.com` because
the sign-in itself lives on `auth.openai.com`, and a session imported without it re-prompts.

**Cloudflare's cookies are excluded because carrying them is worse than not.** `cf_clearance` is bound
to the user agent and address that obtained it. Presented by a different browser it is not a clearance
but a mismatch, and the origin answers a mismatch with the challenge the profile would not otherwise
have faced. Letting the target browser earn its own is strictly better, and this is non-obvious enough
that a future reader would otherwise "fix" it back.

**The unspecified same-site code is the trap that makes this worth shipping as code.** Chromium's
`samesite` column uses `-1` for _unspecified_ and `0` for _None_. Reading `-1` as `None` emits
`SameSite=None` without `Secure`, which Chromium rejects — and the rejection takes down the whole
`addCookies` batch that contained it, so the import reports success over a profile that kept nothing.
The same class of silent failure sits behind the version-24 domain-hash prefix and behind closing the
context: each one produces a confident success message and an empty jar.

**Decryption failure is fatal, not skipped.** From cookie database version 24 Chromium prefixes each
plaintext with SHA-256 of the host key. That prefix is an integrity check, not packaging, so it is
verified rather than merely removed: a wrong key, or a value lifted from another row, becomes a refusal
instead of plausible-looking garbage. Below 24 there is no such check and strict PKCS#7 validation is
what remains. An unknown scheme prefix is refused by name, because Chromium's cookie encryption has
changed twice recently and a decryptor that guesses at the next change imports bytes that are not the
token while reporting that it worked.

**Discovery is separated from import because only one of them needs permission.** The two questions a
user has are "which profile should I name" and "import that one", and folding the first into the second
would mean a Keychain prompt to answer a question that needs no secret. Splitting them also puts the
answer in the shape of the next command's arguments: the `BROWSER` and `PROFILE` columns are literally
what `--from` and `--profile` take.

**`--confirm` guards the read, not the write.** The command writes only to mini-edith's own profile, and the
worst case is a broken local session that re-running the command fixes. What warrants the deliberate keystroke
is the other half: the command asks macOS to unlock another application's Keychain item and decrypts the
user's personal browser cookies. That is the part a user should have to ask for twice, and the reason is
recorded here so the pattern is not read as "local writes are confirmed too".

**macOS only, because only its key storage is predictable.** On Linux the safe-storage password may
live in gnome-keyring, in kwallet, or nowhere at all — Chromium falls back to the literal string
`peanuts`. On Windows, current Chrome wraps the key in app-bound encryption specifically designed so a
non-browser process cannot unwrap it. Each is separate work, and guessing wrong produces a plausible
import and an unusable session.

**Refusing a held profile is safer than seizing it.** The lock already fails fast with the instruction
to stop the running session. An import that silently killed the daemon could destroy a prompt another
terminal is waiting on, so the destructive path is `--restart` and it is opt-in.

## Consequences

An imported session is **shared, not cloned**. It is the same session the source browser holds: signing
out there ends it here, and a rotation there is not followed here. The command says so on success.

Two browsers then present the same session token to ChatGPT. The origin tolerates this, but it is not
a property mini-edith controls, and if that changes this command stops working with no warning.

`src/core/session/chromium-profile.ts` tracks a format owned by someone else. The version check and the
scheme check are the maintenance surface, and both are written to fail loudly so the next format change
is a clear error rather than a subtly broken session.

`ChatGptBrowser.start` is `launchProfile` plus a navigation. The split is what lets the import open the
profile without loading a page.

The command cannot be tested end to end without a real Keychain prompt, so the suite stops short of
`readImportableCookies`: decryption, filtering, and resolution are pinned against injected jars, and the
CLI tests cover only the validation that runs before the Keychain is touched.

What an import may carry is a named `CookieImportTarget`: `chatgptImportTarget` is the two domains,
the two exclusions, and the session-cookie prefix above, and `geminiImportTarget` is Google's (decision 019).
