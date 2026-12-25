import { execFile } from "node:child_process";

/**
 * The one place mini-edith invokes `/usr/bin/security`, so there is exactly one spelling of how a secret
 * leaves the macOS Keychain.
 *
 * mini-edith only reads: `chromium-profile.ts` asks for the safe-storage password another Chromium-family
 * browser created, which carries no account mini-edith can predict. It never creates an item of its own.
 *
 * Output is never logged and failure is never distinguished from absence: a caller learns that no value
 * came back, not why, because the "why" is a Keychain error string that can quote the item it refused.
 */

/**
 * How long a read may wait on macOS's Keychain access dialog. Another browser's safe-storage item does
 * not trust `/usr/bin/security`, so the first read raises a dialog that waits for the user's login
 * password; five seconds killed the read while the user was still typing it.
 */
export const keychainPromptTimeoutMs = 120_000;

/** Runs `security` without a shell and reports failure as undefined; output is never logged. */
function security(args: readonly string[], timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = execFile("/usr/bin/security", [...args], { timeout: timeoutMs }, (error, stdout) => {
      resolve(error ? undefined : stdout);
    });
    // Closed rather than inherited, so a `security` invocation that decides to prompt fails on its own
    // timeout instead of consuming the terminal a command is still using.
    child.stdin?.end();
  });
}

/**
 * A generic-password item's value, or undefined when no such item is readable. The item is identified by
 * its service alone, because a foreign browser's safe-storage item has an account mini-edith cannot know.
 */
export async function readKeychainPassword(service: string, timeoutMs: number): Promise<string | undefined> {
  // `-w` stays last: `man security` reads a trailing `-w` with no value as "prompt through the
  // controlling terminal", which ignores this process's stdin and stalls until the exec timeout.
  const value = await security(["find-generic-password", "-s", service, "-w"], timeoutMs);
  return value?.trim();
}
