import { describe, expect, test } from "bun:test";
import packageJson from "../../package.json";
import { generateHelp } from "@/cli/application.ts";

describe("CLI bootstrap", () => {
  test("prints help with the original raw trailing newlines", async () => {
    const result = await runCli("--help");
    expect(result).toEqual({ stdout: `${generateHelp()}\n`, stderr: "", exitCode: 0 });
  });

  test("prints the package version without operational startup", async () => {
    const result = await runCli("--version");
    expect(result).toEqual({ stdout: `${packageJson.version}\n`, stderr: "", exitCode: 0 });
  });

  test("formats a top-level failure on stderr and exits with one", async () => {
    const result = await runCli("gemini", "unknown");
    expect(result).toEqual({
      stdout: "",
      stderr: "mini-edith: Unknown Gemini command: unknown\n",
      exitCode: 1,
    });
  });
});

async function runCli(...argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn([process.execPath, "src/main.ts", ...argv], {
    cwd: new URL("../..", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: Bun.env.PATH ?? "",
      HOME: "/tmp/mini-edith-cli-test-home",
      MINI_EDITH_DATA_HOME: "/tmp/mini-edith-cli-test-data",
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}
