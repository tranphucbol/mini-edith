import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../../scripts/release.sh");
const workflows = resolve(import.meta.dir, "../../.github/workflows");
let root: string;

function run(command: string[], env: Record<string, string> = {}) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      npm_config_update_notifier: "false",
      ...env,
    },
  });
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

function git(...args: string[]): string {
  const { exitCode, stdout, stderr } = run(["git", ...args]);
  if (exitCode !== 0) throw new Error(stderr);
  return stdout.trim();
}

function release(...args: string[]) {
  return run(["bash", "scripts/release.sh", ...args], { RELEASE_BRANCH: "master" });
}

function commit(subject: string, version: string): void {
  // `files` keeps npm's own log, which it writes under HOME while packing, out of the archive: a file that grows
  // while it is packed fails the pack.
  const manifest = { name: "mini-edith", version, private: true, files: ["dist"] };
  writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
  git("add", "-A");
  git("commit", "--quiet", "--allow-empty", "-m", subject);
}

describe("release script", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "mini-edith-release-"));
    git("init", "--quiet", "--initial-branch=master");
    mkdirSync(join(root, "scripts"));
    cpSync(script, join(root, "scripts/release.sh"));
    commit("feat: first", "0.1.0");
    commit("fix: second", "0.1.0");
    git("tag", "v0.1.0");
    commit("feat: third", "0.2.0");
    git("tag", "-a", "v0.2.0", "-m", "v0.2.0");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("accepts the tag of the version in package.json on master", () => {
    expect(release("check", "v0.2.0")).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  test("refuses a tag that is not the version in package.json", () => {
    git("tag", "v0.3.0");
    const { exitCode, stderr } = release("check", "v0.3.0");
    git("tag", "--delete", "v0.3.0");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("tag v0.3.0 does not match version 0.2.0 in package.json");
  });

  test.each(["0.2.0", "v0.2", "v0.2.0-beta.1", "v00.2.0", "v0.2.0;id", "$(id)"])("refuses the tag name %s", (tag) => {
    const { exitCode, stderr } = release("check", tag);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("is not a vX.Y.Z tag");
  });

  test("refuses a tag that is not checked out", () => {
    git("commit", "--quiet", "--allow-empty", "-m", "chore: later");
    const { exitCode, stderr } = release("check", "v0.2.0");
    git("reset", "--quiet", "--hard", "HEAD^");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("is not the checked-out commit");
  });

  test("refuses a tag that is not on master", () => {
    git("checkout", "--quiet", "-b", "side");
    commit("feat: elsewhere", "0.4.0");
    git("tag", "v0.4.0");
    const { exitCode, stderr } = release("check", "v0.4.0");
    git("checkout", "--quiet", "master");
    git("tag", "--delete", "v0.4.0");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("tag v0.4.0 is not on master");
  });

  test("lists every commit for the first release, and only the new ones for the next", () => {
    const first = release("notes", "v0.1.0").stdout;
    expect(first).toMatch(/^First release\. Changes:\n\n- feat: first \(\w+\)\n- fix: second \(\w+\)\n/);
    const second = release("notes", "v0.2.0").stdout;
    expect(second).toMatch(/^Changes since v0\.1\.0:\n\n- feat: third \(\w+\)\n\n/);
  });

  test("puts the notes written for the tag first", () => {
    mkdirSync(join(root, "docs/releases"), { recursive: true });
    writeFileSync(join(root, "docs/releases/v0.2.0.md"), "Read this first.\n");
    const { stdout } = release("notes", "v0.2.0");
    rmSync(join(root, "docs"), { recursive: true });
    expect(stdout).toStartWith("Read this first.\n\nChanges since v0.1.0:\n");
  });

  test("packs nothing without a build, and never over an existing archive", () => {
    expect(release("pack", "out").stderr).toContain("dist/mini-edith.js is missing");
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist/mini-edith.js"), "");
    expect(release("pack", "out")).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(existsSync(join(root, "out/mini-edith-0.2.0.tgz.sha256"))).toBe(true);
    expect(release("pack", "out").stderr).toContain("exists already");
  }, 60_000);

  test("packs an archive that npm may publish, from a checkout that it may not", () => {
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "dist/mini-edith.js"), "");
    expect(release("pack", "public").exitCode).toBe(0);
    const packed = run(["tar", "-xzOf", "public/mini-edith-0.2.0.tgz", "package/package.json"]).stdout;
    expect(JSON.parse(packed)).toEqual({ name: "mini-edith", version: "0.2.0", files: ["dist"] });
    const manifest = JSON.parse(readFileSync(resolve(import.meta.dir, "../../package.json"), "utf8"));
    expect(manifest.private).toBe(true);
    // npm compares this address with the repository the workflow runs in.
    expect(manifest.repository.url).toBe("git+https://github.com/tranphucbol/mini-edith.git");
  }, 60_000);
});

/** Stands in for gh: `releases` holds the repository's releases, and every call that changes one goes to `changes`. */
const fakeGh = `#!/usr/bin/env bash
set -eu
case "$1 $2" in
  "api --paginate") jq -r "$5" releases ;;
  "api --silent")
    echo "delete \${5##*/}" >> changes
    jq --argjson id "\${5##*/}" 'map(select(.id != $id))' releases > left && mv left releases ;;
  "release create")
    echo "create $3" >> changes
    [ -z "\${KILLED:-}" ] || { echo '[{"id":7,"tag_name":"v0.2.0","draft":true,"published_at":null}]' > releases; exit 137; } ;;
esac
`;

/** The shell text of the named step in the release workflow, which is the last step of its job. */
function stepText(name: string): string {
  const workflow = readFileSync(join(workflows, "release.yml"), "utf8");
  const [, step] = workflow.split(`- name: ${name}\n`);
  return step.slice(step.indexOf("run: |") + "run: |".length).split(/\n {2}\S/)[0];
}

describe.skipIf(Bun.which("jq") === null)("publishing step", () => {
  const step = stepText("Publish the release");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mini-edith-publish-"));
    writeFileSync(join(root, "gh"), fakeGh, { mode: 0o755 });
    writeFileSync(join(root, "mini-edith-0.2.0.tgz"), "archive");
    run(["bash", "-c", "shasum -a 256 mini-edith-0.2.0.tgz > mini-edith-0.2.0.tgz.sha256"]);
    writeFileSync(join(root, "changes"), "");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function publish(env: Record<string, string> = {}) {
    const PATH = `${root}:${process.env.PATH ?? ""}`;
    const { exitCode, stdout } = run(["bash", "-e", "-c", step], { PATH, TAG: "v0.2.0", GH_REPO: "o/r", ...env });
    return { exitCode, stdout, changes: readFileSync(join(root, "changes"), "utf8").trim().split("\n") };
  }
  const releases = (...list: { id: number; tag_name: string; draft: boolean; published_at: string | null }[]): void =>
    writeFileSync(join(root, "releases"), JSON.stringify(list));
  const published = { tag_name: "v0.2.0", draft: false, published_at: "2026-01-01T00:00:00Z" };
  const draft = { tag_name: "v0.2.0", draft: true, published_at: null };

  test("run again after it was killed, removes the draft it left and publishes", () => {
    releases();
    expect(publish({ KILLED: "1" })).toMatchObject({ exitCode: 137, changes: ["create v0.2.0"] });
    expect(publish()).toMatchObject({ exitCode: 0, changes: ["create v0.2.0", "delete 7", "create v0.2.0"] });
  });

  test("leaves the releases and drafts of other tags alone", () => {
    releases({ ...published, id: 1, tag_name: "v0.1.0" }, { ...draft, id: 2, tag_name: "v0.3.0" });
    expect(publish()).toMatchObject({ exitCode: 0, changes: ["create v0.2.0"] });
  });

  const kept: [string, Parameters<typeof releases>][] = [
    ["a published release", [{ ...published, id: 3 }]],
    [
      "a published release that has a draft beside it",
      [
        { ...draft, id: 4 },
        { ...published, id: 5 },
      ],
    ],
    ["a draft that was public before", [{ ...published, id: 6, draft: true }]],
  ];
  for (const [name, list] of kept) {
    test(`changes nothing when the tag has ${name}`, () => {
      releases(...list);
      const { exitCode, stdout, changes } = publish();
      expect({ exitCode, changes }).toEqual({ exitCode: 1, changes: [""] });
      expect(stdout).toContain("Release v0.2.0 is published already");
    });
  }

  test("stops when the releases cannot be read or the archive is damaged", () => {
    expect(publish()).toMatchObject({ exitCode: 2, changes: [""] });
    releases();
    writeFileSync(join(root, "mini-edith-0.2.0.tgz"), "damaged");
    expect(publish()).toMatchObject({ exitCode: 1, changes: [""] });
  });
});

/** Stands in for the registry: `status` and `answer` hold its reply, and without them it cannot be reached. */
const fakeCurl = `#!/usr/bin/env bash
set -eu
[ "\${!#}" = https://registry.npmjs.org/mini-edith ]
while [ "$1" != -o ]; do shift; done
cp answer "$2"
cat status
`;

describe.skipIf(Bun.which("jq") === null)("npm step", () => {
  const step = stepText("Publish to npm");
  const integrity = `sha512-${createHash("sha512").update("archive").digest("base64")}`;
  const command = "publish ./mini-edith-0.2.0.tgz --access public --ignore-scripts";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mini-edith-npm-"));
    writeFileSync(join(root, "curl"), fakeCurl, { mode: 0o755 });
    writeFileSync(join(root, "npm"), '#!/bin/sh\necho "$*" >> calls\nexit "${NPM_EXIT:-0}"\n', { mode: 0o755 });
    writeFileSync(join(root, "mini-edith-0.2.0.tgz"), "archive");
    run(["bash", "-c", "shasum -a 256 mini-edith-0.2.0.tgz > mini-edith-0.2.0.tgz.sha256"]);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function answer(status: number, body: string): void {
    writeFileSync(join(root, "status"), String(status));
    writeFileSync(join(root, "answer"), body);
  }
  const versions = (list: Record<string, string>): string =>
    JSON.stringify({
      name: "mini-edith",
      versions: Object.fromEntries(
        Object.entries(list).map(([version, value]) => [version, { dist: { integrity: value } }]),
      ),
    });
  function publish(env: Record<string, string> = {}) {
    const PATH = `${root}:${process.env.PATH ?? ""}`;
    const { exitCode, stdout } = run(["bash", "-e", "-c", step], { PATH, TAG: "v0.2.0", ...env });
    const calls = existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim() : "";
    return { exitCode, stdout, calls };
  }

  test("ends with a notice while the package is not on npm", () => {
    answer(404, '{"error":"Not found"}');
    const { exitCode, stdout, calls } = publish();
    expect({ exitCode, calls }).toEqual({ exitCode: 0, calls: "" });
    expect(stdout).toContain("::notice::mini-edith is not on npm yet");
  });

  test("publishes the archive as a new version, and fails when npm does", () => {
    answer(200, versions({ "0.1.0": integrity }));
    expect(publish()).toMatchObject({ exitCode: 0, calls: command });
    expect(publish({ NPM_EXIT: "1" }).exitCode).toBe(1);
  });

  test("does nothing when npm has the same archive", () => {
    answer(200, versions({ "0.2.0": integrity }));
    const { exitCode, stdout, calls } = publish();
    expect({ exitCode, calls }).toEqual({ exitCode: 0, calls: "" });
    expect(stdout).toContain("::notice::npm has this archive as v0.2.0 already");
  });

  test("fails when npm has other content as this version", () => {
    answer(200, versions({ "0.2.0": "sha512-other" }));
    const { exitCode, stdout, calls } = publish();
    expect({ exitCode, calls }).toEqual({ exitCode: 1, calls: "" });
    expect(stdout).toContain("::error::npm has other content as v0.2.0");
  });

  test.each([
    [404, "<html>Not found</html>"],
    [404, '{"error":"no such route"}'],
    [500, '{"error":"Not found"}'],
    [503, ""],
    [503, '{"name":"mini-edith","versions":{}}'],
    [200, "{}"],
    [200, "<html></html>"],
  ])("fails on the registry answer %i %s", (status, body) => {
    answer(status, body);
    const { exitCode, stdout, calls } = publish();
    expect({ exitCode, calls }).toEqual({ exitCode: 1, calls: "" });
    expect(stdout).toContain("::error::npm answered with status");
  });

  test("stops when the registry cannot be reached or the archive is damaged", () => {
    expect(publish()).toMatchObject({ exitCode: 1, calls: "" });
    answer(200, versions({}));
    writeFileSync(join(root, "mini-edith-0.2.0.tgz"), "damaged");
    expect(publish()).toMatchObject({ exitCode: 1, calls: "" });
  });
});

describe("workflows", () => {
  const texts = ["ci.yml", "release.yml"].map((name) => readFileSync(join(workflows, name), "utf8"));

  test("pin every action to a full commit and name its version", () => {
    const uses = texts.flatMap((text) => text.match(/^\s*(?:- )?uses: .*$/gm) ?? []);
    expect(uses.length).toBeGreaterThan(5);
    for (const line of uses) {
      expect(line).toMatch(/uses: (?:\.\/\.github\/workflows\/ci\.yml|[\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+)$/);
    }
  });

  test("write only in the publishing jobs, and put no event data into a shell line", () => {
    const [ci, publish] = texts;
    expect(ci).not.toContain("write");
    expect(publish.match(/: write/g)).toHaveLength(2);
    const [, release, npm] = publish.split(/\n {2}(?:publish|npm):\n/);
    expect(release).toContain("permissions:\n      contents: write\n    steps:");
    expect(npm).toContain("permissions:\n      id-token: write\n    steps:");
    for (const job of [release, npm]) expect(job).not.toMatch(/checkout|scripts\/|npm (?:install|ci)|bun /);
    for (const text of texts) {
      expect(text).not.toContain("pull_request_target");
      expect(text).not.toContain("secrets.");
      expect(text.match(/run: .*\$\{\{/g)).toBeNull();
      for (const step of text.split("run: |").slice(1)) expect(step.split(/\n {2,6}\S/)[0]).not.toContain("${{");
    }
  });
});
