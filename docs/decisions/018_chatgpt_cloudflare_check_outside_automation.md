# 018: ChatGPT's Cloudflare Check Passed Outside Automation

Status: Accepted

## Decision

When ChatGPT's held profile needs a Cloudflare clearance, mini-edith gets it from an ordinary, unautomated
window of the same browser binary, on the same profile, from the same machine, and then continues to drive
that profile with Playwright.

`src/browser/chatgpt-clearance.ts` starts the binary the session launches (the configured
`browser.channel` or `browser.executablePath`, else the bundled Chromium) with only
`--user-data-dir=<chatgpt profile> --use-mock-keychain --password-store=basic --no-first-run
--no-default-browser-check https://chatgpt.com/`. No remote debugging port, no automation flag, no script.
It waits until the profile's `Cookies` database holds a `chatgpt.com` `cf_clearance` whose ciphertext
differs from the one it started with, then sends SIGTERM. It gives up after two minutes.

This runs in two places:

- **`chatgpt import-session`**, after the cookies are written. The import still clears every cookie on
  ChatGPT's domains first and still does not carry the source browser's `cf_clearance` (decision 017);
  the plain window then earns the profile's own.
- **`ChatGptBrowser.passChallenge`**, whenever a navigation lands on the interstitial: at `serve` start
  and on every prompt's `open`. The held window is closed, the plain window runs, and the held window is
  relaunched minimized and repeats the navigation. If the check still stands, the turn fails with
  `cloudflareChallengeMessage`.

The profile lock (decision 007) is held across the plain window. Closing the held context does not release
it, so no other `serve` can take the profile in between. While the plain window runs, `status` reports a
browser that is open and challenged instead of waiting it out.

## Rationale

Measured Oct 3–5 2026 with a probe script, on Chrome 153 and on the bundled Chrome for Testing 151, with the
same results on both (14 of 14 observations):

- A profile with an imported session and no clearance loads signed-in ChatGPT on the first Playwright
  launch, and the page earns a `cf_clearance` within seconds.
- The next launch carrying that clearance is answered with a 403 interstitial, and
  `challenges.cloudflare.com` answers 401. The challenge then re-runs for as long as the window is left
  open, visible or minimized. Dropping only that cookie makes the page load again. Dropping every other
  Cloudflare cookie does not.
- The same binary on the same blocked profile, started without Playwright, passes the challenge in about
  three seconds and replaces the clearance. Every Playwright launch after that loads, including launches
  where the page refreshes the clearance under automation.

So the session was never the problem. The block was a clearance minted while the browser was automated.
Re-importing could not fix it, since the import never navigates. Signing in again could not fix it either.

The options were:

1. **Strip or block `cf_clearance` before every launch.** This works, and it is evasion: it hides from
   Cloudflare the one signal its check produced about this browser. Decision 011 declines that.
2. **Spoof the user agent or suppress `navigator.webdriver`.** Declined by decision 011 for the same
   reason.
3. **Accept the block.** Every user who imports a session hits it within a prompt or two, and the only fix
   left is a manual procedure nobody would discover.
4. **Have a real browser pass the check on mini-edith's own profile.** Chosen.

Option 4 misrepresents nothing. The window is a genuine browser that the user can see, on the user's
machine and network, running the binary Cloudflare will later see. The check is actually run and actually
passed, and Cloudflare decides the outcome. If the check asks for a click, the click is the user's. What
mini-edith gains is the outcome a user would get by opening ChatGPT in that browser themselves. This differs
from what decision 017 rejected: that was carrying a clearance minted by a _different_ browser, under a
different user agent, which Cloudflare reads as a mismatch.

The wait reads the cookie database rather than watching the page. Chromium commits its cookie jar about every
thirty seconds and loses uncommitted cookies on SIGTERM, so a window closed as soon as the page looked like
ChatGPT left the old, rejected clearance on disk. `--use-mock-keychain` is required because Playwright
encrypts the profile's cookies under the mock key on macOS. Without it the window would read none of them and
would write its clearance under a key the held session cannot read.

`browser.channel` is translated to a binary path through Playwright's fixed macOS install locations.
Decision 008 keeps branded channels out of the launch default; this table only resolves a channel the user
configured.

## Consequences

- A new import opens a visible browser window for about 5–35 seconds. The import says so before it
  happens. A window that times out, closes early, or cannot start does not fail the import: the session
  landed, and the held window repeats the step on its first blocked page load. The JSON result reports
  `clearance` as `cleared`, `timed-out`, `exited`, or `failed`.
- How long one plain-window clearance lasts is not measured. A daemon that is blocked again repeats the
  step on its next prompt, which adds up to about 35 seconds to that prompt and opens a window briefly.
- Cloudflare may stop accepting clearances under automation even after a real pass. That would show up as
  `cloudflareChallengeMessage` after the plain window reported `cleared`. Option 3 is the fallback.
- This depends on OpenAI's and Cloudflare's current behaviour. Using ChatGPT's web app from automation
  may conflict with OpenAI's terms of use, and that question is the same one decision 011 already accepts.
