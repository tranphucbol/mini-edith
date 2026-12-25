import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { LogRecord } from "@/core/debug.ts";
import { ChatGptSessionStore, sessionsFileMode, sessionsFileVersion } from "@/services/chatgpt/sessions.ts";

/** A store on a private path, with whatever the logger was told about it. */
async function store(): Promise<{ store: ChatGptSessionStore; path: string; records: LogRecord[] }> {
  const path = join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-sessions-")), "chatgpt-sessions.json");
  const records: LogRecord[] = [];
  return { store: new ChatGptSessionStore({ path, logger: { log: (record) => records.push(record) } }), path, records };
}

describe("ChatGPT session store", () => {
  test("round-trips the bindings", async () => {
    const fixture = await store();
    await fixture.store.save(
      new Map([
        ["alpha", "conversation-a"],
        ["beta", "conversation-b"],
      ]),
    );

    expect(await fixture.store.load()).toEqual(
      new Map([
        ["alpha", "conversation-a"],
        ["beta", "conversation-b"],
      ]),
    );
  });

  test("reads a first run as no bindings, without complaining about a file that was never written", async () => {
    const fixture = await store();

    expect(await fixture.store.load()).toEqual(new Map());
    expect(fixture.records).toEqual([]);
  });

  test("keeps the file owner-only, because a conversation id reads a whole thread back", async () => {
    const fixture = await store();
    await fixture.store.save(new Map([["alpha", "conversation-a"]]));

    expect((await stat(fixture.path)).mode & 0o777).toBe(sessionsFileMode);
    expect(sessionsFileMode).toBe(0o600);
  });

  test("treats a corrupt file as empty rather than refusing to start the daemon", async () => {
    // Losing a binding costs one `--session <name> --new`; refusing to start costs the whole daemon,
    // and the daemon is what holds the signed-in browser.
    for (const body of ["", "{", "[]", '"nonsense"', '{"version":1}', '{"version":99,"sessions":{}}']) {
      const fixture = await store();
      await writeFile(fixture.path, body);

      expect(await fixture.store.load()).toEqual(new Map());
      expect(fixture.records.map((record) => record.level)).toEqual(["warn"]);
      expect(fixture.records[0].message).toBe("chatgpt.sessions file could not be read");
    }
  });

  test("drops an entry that could never be named on the command line", async () => {
    const fixture = await store();
    await writeFile(
      fixture.path,
      JSON.stringify({
        version: sessionsFileVersion,
        sessions: { alpha: "conversation-a", "Not A Name": "conversation-b", beta: 7, gamma: "" },
      }),
    );

    expect(await fixture.store.load()).toEqual(new Map([["alpha", "conversation-a"]]));
  });

  test("replaces the file rather than merging into it, so an unbound name stays unbound", async () => {
    const fixture = await store();
    await fixture.store.save(new Map([["alpha", "conversation-a"]]));
    await fixture.store.save(new Map([["beta", "conversation-b"]]));

    expect(await fixture.store.load()).toEqual(new Map([["beta", "conversation-b"]]));
  });

  test("surfaces a write it could not make, so the daemon can log it against the turn", async () => {
    const unwritable = new ChatGptSessionStore({ path: join("/proc/mini-edith-does-not-exist", "s.json") });

    await expect(unwritable.save(new Map([["alpha", "conversation-a"]]))).rejects.toThrow();
  });
});
