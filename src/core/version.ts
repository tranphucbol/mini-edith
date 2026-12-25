import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

declare const __MINI_EDITH_VERSION__: string;

/**
 * The build stamps the version in. Running from a source tree has no stamp, so the nearest enclosing
 * package.json is read instead; the search makes that work from any depth this module is placed at.
 */
export function embeddedVersion(): string {
  if (typeof __MINI_EDITH_VERSION__ !== "undefined") return __MINI_EDITH_VERSION__;
  let directory = dirname(fileURLToPath(import.meta.url));
  for (let levels = 0; levels < 5; levels += 1) {
    try {
      return (JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8")) as { version: string }).version;
    } catch {
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  return "unknown";
}
