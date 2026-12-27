import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { checkImageDirectory, saveImages, type ImageDownloader } from "@/cli/chatgpt-images.ts";

const images = [
  { url: "https://images.openai.com/static-rsc-4/one", title: "One" },
  { url: "https://images.openai.com/static-rsc-4/two", title: "Two" },
];

function downloader(mimeTypes: Record<string, string | Error>): ImageDownloader {
  return async (url) => {
    const outcome = mimeTypes[url];
    if (outcome instanceof Error) throw outcome;
    return { mimeType: outcome ?? "image/jpeg", bytes: new TextEncoder().encode(url) };
  };
}

describe("ChatGPT answer image saving", () => {
  test("writes each image under its prefix and number, named by its type, creating the directory", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mini-edith-images-"));
    const saved = await saveImages(images, {
      dir: "out/nested",
      cwd,
      force: false,
      prefix: "turn-2-image-",
      download: downloader({ [images[1].url]: "image/png" }),
    });

    expect(saved.map((image) => image.path)).toEqual([
      join("out/nested", "turn-2-image-1.jpg"),
      join("out/nested", "turn-2-image-2.png"),
    ]);
    expect(await readFile(join(cwd, "out/nested/turn-2-image-2.png"), "utf8")).toBe(images[1].url);
  });

  test("keeps a failed image's row with its error and still saves the rest", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mini-edith-images-"));
    const saved = await saveImages(images, {
      dir: ".",
      cwd,
      force: false,
      prefix: "image-",
      download: downloader({ [images[0].url]: new Error("The image request failed (HTTP 404).") }),
    });

    expect(saved[0]).toEqual({ ...images[0], error: "The image request failed (HTTP 404)." });
    expect(saved[1].path).toBe("image-2.jpg");
  });

  test("writes a drawing from its own data without downloading, and trusts no other data URL", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mini-edith-images-"));
    const url = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
    const saved = await saveImages([images[0], { url, title: "Drawn", drawing: true }, { url }], {
      dir: ".",
      cwd,
      force: false,
      prefix: "turn-1-image-",
      download: downloader({ [url]: new Error("refused") }),
    });

    expect(saved.map((image) => image.path)).toEqual(["turn-1-image-1.jpg", "turn-1-image-2.svg", undefined]);
    expect(saved[2].error).toBe("refused");
    expect(await readFile(join(cwd, "turn-1-image-2.svg"), "utf8")).toBe("<svg/>");
  });

  test("refuses to overwrite an existing file unless forced", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mini-edith-images-"));
    await writeFile(join(cwd, "image-1.jpg"), "mine");
    const options = { dir: ".", cwd, prefix: "image-", download: downloader({}) };

    const refused = await saveImages(images.slice(0, 1), { ...options, force: false });
    expect(refused[0].error).toContain("already exists");
    expect(await readFile(join(cwd, "image-1.jpg"), "utf8")).toBe("mine");

    const forced = await saveImages(images.slice(0, 1), { ...options, force: true });
    expect(forced[0].path).toBe("image-1.jpg");
    expect(await readFile(join(cwd, "image-1.jpg"), "utf8")).toBe(images[0].url);
  });

  test("refuses an images path that is a file", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mini-edith-images-"));
    await writeFile(join(cwd, "taken"), "");

    await expect(checkImageDirectory("taken", cwd)).rejects.toThrow("--images taken is not a directory");
    await expect(checkImageDirectory("absent", cwd)).resolves.toBeUndefined();
  });
});
