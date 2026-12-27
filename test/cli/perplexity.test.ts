import { describe, expect, test } from "bun:test";
import { runApplication } from "@/cli/application.ts";
import { chromiumImportSupported } from "@/core/session/chromium-profile.ts";
import { dependencies } from "./harness.ts";

/** Nothing here may reach `readImportableCookies`, whose first act is a Keychain prompt. */
describe("Perplexity session import validation", () => {
  const base = ["perplexity", "import-session", "--from", "brave"];
  const run = (args: string[]) => runApplication(args, dependencies());

  test.if(chromiumImportSupported())("refuses without explicit confirmation", async () => {
    await expect(run(base)).rejects.toThrow(
      "Perplexity import-session reads the source browser's Keychain item and requires explicit --confirm",
    );
  });

  test("requires the source browser and rejects stray input", async () => {
    await expect(run(["perplexity", "import-session", "--confirm"])).rejects.toThrow("Missing required option --from");
    await expect(run([...base, "Personal", "--confirm"])).rejects.toThrow("accepts no arguments");
    await expect(run([...base, "--source", "x", "--confirm"])).rejects.toThrow("Unknown option(s): --source");
    await expect(run(["perplexity", "auth", "extra"])).rejects.toThrow("Perplexity auth accepts no arguments");
  });
});
