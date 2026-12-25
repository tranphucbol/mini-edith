import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { runApplication } from "@/cli/application.ts";
import { mimeTypeFor, readAttachments } from "@/cli/commands/gemini.ts";
import { chromiumImportSupported } from "@/core/session/chromium-profile.ts";
import { dependencies } from "./harness.ts";

describe("Gemini attachments", () => {
  test("declares a MIME type by extension, with source files as plain text", () => {
    expect(mimeTypeFor("report.PDF")).toBe("application/pdf");
    expect(mimeTypeFor("main.go")).toBe("text/plain");
    expect(mimeTypeFor("blob")).toBe("application/octet-stream");
  });

  test("reads files against the caller's directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mini-edith-gemini-cli-"));
    await writeFile(join(directory, "note.txt"), "zebra-42");

    expect(await readAttachments(directory, ["note.txt"])).toEqual([
      { name: "note.txt", mimeType: "text/plain", data: Buffer.from("zebra-42").toString("base64") },
    ]);
  });

  test("refuses missing, empty, too many, and same-named files before sending", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mini-edith-gemini-cli-"));
    await writeFile(join(directory, "empty.txt"), "");
    await writeFile(join(directory, "a.txt"), "a");

    await expect(readAttachments(directory, ["missing.txt"])).rejects.toThrow(
      "--file missing.txt is not a readable file",
    );
    await expect(readAttachments(directory, ["empty.txt"])).rejects.toThrow("--file empty.txt is empty");
    await expect(readAttachments(directory, ["a.txt", "./a.txt"])).rejects.toThrow(
      "Two attached files are named a.txt",
    );
    await expect(
      readAttachments(
        directory,
        Array.from({ length: 11 }, () => "a.txt"),
      ),
    ).rejects.toThrow("At most 10 files");
  });
});

describe("Gemini session import validation", () => {
  // Elsewhere the platform refusal comes first.
  test.if(chromiumImportSupported())("refuses without explicit confirmation, before reading anything", async () => {
    // An empty browser directory: any read of it fails with its own error, long before the Keychain.
    const directory = await mkdtemp(join(tmpdir(), "mini-edith-gemini-import-"));
    try {
      await expect(
        runApplication(["gemini", "import-session", "--from", "brave", "--dir", directory], dependencies()),
      ).rejects.toThrow(
        "Gemini import-session reads the source browser's Keychain item and copies its whole Google account session; " +
          "it requires explicit --confirm",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
