import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { toolRegistry } from "@/cli/registry.ts";

const root = join(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const markdown = (directory: string) =>
  readdirSync(join(root, directory), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".md"))
    .map((file) => join(directory, file));

/** GitHub's heading slug: lower case, punctuation dropped, spaces turned into hyphens. */
const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s/g, "-");

const anchors = (path: string) =>
  read(path)
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .filter((line) => /^#{1,6} /.test(line))
    .map((line) => slug(line.replace(/^#+ /, "")));

/** Every relative link in a page whose file or heading does not exist. */
function brokenLinks(path: string): string[] {
  const text = read(path).replace(/```[\s\S]*?```|`[^`]*`/g, "");
  return [...text.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((link) => !/^[a-z]+:/.test(link))
    .filter((link) => {
      const [file, anchor] = link.split("#");
      const target = file ? relative(root, join(root, dirname(path), file)) : path;
      if (!existsSync(join(root, target))) return true;
      return anchor !== undefined && !anchors(target).includes(anchor);
    })
    .map((link) => `${path}: ${link}`);
}

describe("documentation", () => {
  const pages = markdown("docs/guide");

  test("every relative link and anchor resolves", () => {
    const files = ["README.md", "AGENTS.md", ...markdown("docs"), ...markdown("skills")];
    expect(files.flatMap(brokenLinks)).toEqual([]);
  });

  test("README lists every guide page", () => {
    for (const page of pages) expect(read("README.md")).toContain(`](${page})`);
  });

  test("every decision record the code cites exists", () => {
    const records = readdirSync(join(root, "docs/decisions"));
    const sources = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" }).filter((file) =>
      file.endsWith(".ts"),
    );
    for (const file of sources) {
      const text = read(join("src", file));
      for (const [, name] of text.matchAll(/docs\/decisions\/(\w+\.md)/g)) expect(records).toContain(name);
      for (const [, number] of text.matchAll(/\bdecision (\d{3})\b/gi)) {
        expect({ file, number, exists: records.some((record) => record.startsWith(`${number}_`)) }).toEqual({
          file,
          number,
          exists: true,
        });
      }
    }
  });

  test("every command is named on a guide page", () => {
    const text = pages.map(read).join("\n");
    const usages = toolRegistry.flatMap((tool) =>
      Object.keys(tool.commands).map((command) => `mini-edith ${tool.area} ${command}`),
    );
    expect(usages.filter((usage) => !new RegExp(`${usage}\\b`).test(text))).toEqual([]);
  });
});
