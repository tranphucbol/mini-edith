import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { writeStreamToFile } from "@/cli/files.ts";

async function* chunks(parts: number[][], failAfter = false): AsyncIterable<Uint8Array> {
  for (const part of parts) yield Uint8Array.from(part);
  if (failAfter) throw new Error("stream broke");
}

describe("writeStreamToFile", () => {
  test("writes a new file and returns its size", async () => {
    const root = await mkdtemp(join(tmpdir(), "mini-edith-stream-"));
    const path = join(root, "out.bin");
    expect(await writeStreamToFile(path, chunks([[1, 2], [3]]), false)).toBe(3);
    expect(new Uint8Array(await readFile(path))).toEqual(Uint8Array.of(1, 2, 3));
  });

  test("refuses an existing file without --force and leaves it alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "mini-edith-stream-"));
    const path = join(root, "out.bin");
    await writeFile(path, "keep");
    await expect(writeStreamToFile(path, chunks([[1]]), false)).rejects.toThrow(
      `${path} already exists. Pass --force to overwrite it.`,
    );
    expect(await readFile(path, "utf8")).toBe("keep");
  });

  test("removes a partial new file when the stream fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "mini-edith-stream-"));
    await expect(writeStreamToFile(join(root, "out.bin"), chunks([[1]], true), false)).rejects.toThrow("stream broke");
    expect(await readdir(root)).toEqual([]);
  });

  test("keeps the old file when a forced replacement fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "mini-edith-stream-"));
    const path = join(root, "out.bin");
    await writeFile(path, "keep");
    await expect(writeStreamToFile(path, chunks([[1]], true), true)).rejects.toThrow("stream broke");
    expect(await readdir(root)).toEqual(["out.bin"]);
    expect(await readFile(path, "utf8")).toBe("keep");
  });
});
