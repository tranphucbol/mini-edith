import { mkdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { writeStreamToFile } from "@/cli/files.ts";
import { downloadOpenAiImage, type OpenAiImageOptions } from "@/core/http/openai-images.ts";
import type { ChatGptImage } from "@/services/chatgpt/citations.ts";

/** One answer image, with where `--images` wrote it or why it could not. */
export type SavedImage = ChatGptImage & { path?: string; bytes?: number; error?: string };

export type ImageDownloader = (url: string, options: OpenAiImageOptions) => ReturnType<typeof downloadOpenAiImage>;

const extensions: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

/**
 * Refuses an `--images` path that exists but is not a directory, before the prompt is spent on an answer
 * whose images could not be written.
 */
export async function checkImageDirectory(dir: string, cwd: string): Promise<void> {
  const info = await stat(resolve(cwd, dir)).catch(() => undefined);
  if (info !== undefined && !info.isDirectory()) throw new Error(`--images ${dir} is not a directory`);
}

/**
 * Writes each image into `dir` as `<prefix><n>.<ext>`, one at a time, creating the directory first. A
 * drawing is already in hand and becomes a `.svg` file; every other image is downloaded. A failed image
 * keeps its row with an `error` and the rest are still saved. An existing file is refused unless `force`,
 * and a failed write leaves no partial file.
 */
export async function saveImages(
  images: readonly ChatGptImage[],
  options: {
    dir: string;
    cwd: string;
    force: boolean;
    prefix: string;
    download?: ImageDownloader;
    imageOptions?: OpenAiImageOptions;
  },
): Promise<SavedImage[]> {
  if (images.length === 0) return [];
  const absolute = resolve(options.cwd, options.dir);
  await mkdir(absolute, { recursive: true });
  const download = options.download ?? downloadOpenAiImage;
  const saved: SavedImage[] = [];
  for (const [index, image] of images.entries()) {
    try {
      const { mimeType, bytes } = image.drawing
        ? drawingFile(image.url)
        : await download(image.url, options.imageOptions ?? {});
      const name = `${options.prefix}${index + 1}.${extensions[mimeType] ?? "img"}`;
      const shownAs = join(options.dir, name);
      await writeStreamToFile(join(absolute, name), once(bytes), options.force, shownAs);
      saved.push({ ...image, path: shownAs, bytes: bytes.byteLength });
    } catch (error) {
      saved.push({ ...image, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return saved;
}

/** The file inside a drawing's `data:` URL, which `services/chatgpt/citations.ts` wrote. */
function drawingFile(url: string): { mimeType: string; bytes: Uint8Array } {
  const prefix = "data:image/svg+xml;base64,";
  if (!url.startsWith(prefix)) throw new Error("The drawing is not an SVG data URL");
  return { mimeType: "image/svg+xml", bytes: Buffer.from(url.slice(prefix.length), "base64") };
}

async function* once(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}
