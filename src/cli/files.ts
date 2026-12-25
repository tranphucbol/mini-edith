import { randomBytes } from "node:crypto";
import { open, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Refuses an overwrite before a command spends time producing the file's contents. The path is checked
 * against the caller's working directory and named as the caller typed it.
 */
export async function refuseExistingFile(file: string, force: boolean, cwd = process.cwd()): Promise<void> {
  if (force) return;
  const exists = await stat(resolve(cwd, file)).then(
    () => true,
    () => false,
  );
  if (exists) throw new Error(`${file} already exists. Pass --force to overwrite it.`);
}

/**
 * Writes `chunks` to exactly one file, `path`, as they arrive. Without `force` the file is created
 * exclusively, so one that appeared since `refuseExistingFile` is still never overwritten; with it the
 * bytes land in a hidden sibling that replaces `path` only once complete. A failed write leaves nothing
 * behind. Returns the number of bytes written.
 */
export async function writeStreamToFile(
  path: string,
  chunks: AsyncIterable<Uint8Array>,
  force: boolean,
  shownAs = path,
): Promise<number> {
  const target = force ? join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.partial`) : path;
  let handle: FileHandle | undefined;
  try {
    handle = await open(target, "wx", 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`${shownAs} already exists. Pass --force to overwrite it.`, { cause: error });
    }
    throw error;
  }
  let written = 0;
  try {
    for await (const chunk of chunks) {
      for (let offset = 0; offset < chunk.byteLength;) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        offset += bytesWritten;
      }
      written += chunk.byteLength;
    }
    await handle.close();
    handle = undefined;
    if (force) await rename(target, path);
    return written;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(target).catch(() => undefined);
    throw error;
  }
}
