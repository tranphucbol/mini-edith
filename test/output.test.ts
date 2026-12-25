import { describe, expect, test } from "bun:test";
import { formatTable } from "@/output.ts";

test("formats aligned tables", () => {
  expect(
    formatTable([
      { name: "api", status: "Running" },
      { name: "worker-long", status: "Pending" },
    ]),
  ).toBe(["NAME         STATUS ", "-----------  -------", "api          Running", "worker-long  Pending"].join("\n"));
});

test("selects and orders table columns", () => {
  expect(
    formatTable(
      [{ service: "atom", tag: "v1.2.3", image: "registry/atom:v1.2.3", ready: "2/2" }],
      ["tag", "ready", "service"],
    ),
  ).toBe(["TAG     READY  SERVICE", "------  -----  -------", "v1.2.3  2/2    atom   "].join("\n"));
});

test("rejects unknown table columns", () => {
  expect(() => formatTable([{ service: "atom", tag: "v1.2.3" }], ["version"])).toThrow(
    "Unknown table column(s): version. Available: service, tag",
  );
});

test("escapes terminal control characters in table values", () => {
  const table = formatTable([{ value: "line one\nline two\t\u001b[31msecret" }]);

  expect(table).toContain("line one\\nline two\\t\\u001b[31msecret");
  expect(table).not.toContain("\u001b");
});

describe("printOutput process contract", () => {
  test("prints default tables including null rendering and one final newline", async () => {
    expect(await runOutput(`printOutput([{ name: "api", value: null }], false)`)).toBe(
      "NAME  VALUE\n----  -----\napi   -    \n",
    );
  });

  test("prints pretty JSON with one final newline", async () => {
    expect(await runOutput(`printOutput({ name: "api", value: null }, true)`)).toBe(
      `{\n  "name": "api",\n  "value": null\n}\n`,
    );
  });

  test("prints selected table columns in the requested order", async () => {
    expect(await runOutput(`printOutput([{ name: "api", status: "ready" }], false, ["status", "name"])`)).toBe(
      "STATUS  NAME\n------  ----\nready   api \n",
    );
  });

  test("prints the exact empty result", async () => {
    expect(await runOutput(`printOutput([], false)`)).toBe("No results.\n");
  });

  test("normalizes raw string output to one final newline", async () => {
    expect(await runOutput(`printOutput("line one", false)`)).toBe("line one\n");
    expect(await runOutput(`printOutput("line one\\n", false)`)).toBe("line one\n");
  });

  test("prints string results as JSON strings in JSON mode", async () => {
    expect(await runOutput(`printOutput("line one", true)`)).toBe('"line one"\n');
  });
});

async function runOutput(statement: string): Promise<string> {
  const child = Bun.spawn([process.execPath, "-e", `import { printOutput } from "./src/output.ts"; ${statement};`], {
    cwd: new URL("..", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  return stdout;
}
