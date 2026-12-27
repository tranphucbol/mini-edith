import type { BrowserContext, Page } from "playwright";
import { createDirectoryLock, profileLockDirectory, type DirectoryLock } from "@/core/session/lock.ts";

/**
 * Where a held window sits: asked for far beyond the bottom-right corner, which macOS clamps to a corner
 * sliver about 40 px square.
 *
 * Not minimized as ChatGPT's is: a minimized window produces no frames, and Gemini renders its mode picker
 * and an opened conversation's turns only on frames, so each took 20 to 35 s minimized against about 2 s
 * here. A window left mostly on screen would cover the user's work.
 */
const outOfViewBounds = { left: 100_000, top: 100_000, width: 1280, height: 900 } as const;

export async function placeOutOfView(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  const { windowId } = await cdp.send("Browser.getWindowForTarget");
  // A window restored from a saved minimized or maximized state ignores bounds until it is normal.
  await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
  await cdp.send("Browser.setWindowBounds", { windowId, bounds: outOfViewBounds });
  await cdp.detach();
}

/** A daemon holds its profile for as long as it runs, so only a dead owner may be displaced. */
export function createHeldProfileLock(profile: string, contended: (holder: string) => string): DirectoryLock {
  return createDirectoryLock({
    directory: profileLockDirectory(profile),
    timeoutMs: 0,
    retryMs: 1,
    stale: (owner, { isProcessAlive }) => !isProcessAlive(owner.pid),
    contended: (owner) => new Error(contended(owner ? ` (pid ${owner.pid})` : "")),
  });
}
