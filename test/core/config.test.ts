import { describe, expect, test } from "bun:test";
import { loadConfig } from "@/core/config.ts";

const home = "/home/tester";

describe("loadConfig", () => {
  test("keeps every daemon's profile, socket, bindings and jobs under the default data root", () => {
    expect(loadConfig({}, home)).toEqual({
      dataRoot: "/home/tester/.local/share/mini-edith",
      chatgptProfile: "/home/tester/.local/share/mini-edith/chatgpt-browser",
      chatgptSocket: "/home/tester/.local/share/mini-edith/chatgpt.sock",
      chatgptSessions: "/home/tester/.local/share/mini-edith/chatgpt-sessions.json",
      chatgptJobs: "/home/tester/.local/share/mini-edith/chatgpt-jobs",
      geminiProfile: "/home/tester/.local/share/mini-edith/gemini-browser",
      geminiSocket: "/home/tester/.local/share/mini-edith/gemini.sock",
      geminiSessions: "/home/tester/.local/share/mini-edith/gemini-sessions.json",
      geminiJobs: "/home/tester/.local/share/mini-edith/gemini-jobs",
      perplexityProfile: "/home/tester/.local/share/mini-edith/perplexity-browser",
      perplexitySocket: "/home/tester/.local/share/mini-edith/perplexity.sock",
      perplexitySessions: "/home/tester/.local/share/mini-edith/perplexity-sessions.json",
      perplexityJobs: "/home/tester/.local/share/mini-edith/perplexity-jobs",
      browser: {},
    });
  });

  test("follows either data-root variable for every artifact", () => {
    const xdg = loadConfig({ XDG_DATA_HOME: "/data" }, home);
    const explicit = loadConfig({ MINI_EDITH_DATA_HOME: "/explicit", XDG_DATA_HOME: "/data" }, home);
    for (const [config, root] of [
      [xdg, "/data/mini-edith/"],
      [explicit, "/explicit/"],
    ] as const) {
      const { dataRoot, browser: _browser, ...paths } = config;
      expect(`${dataRoot}/`).toBe(root);
      for (const path of Object.values(paths)) expect(path).toStartWith(root);
    }
  });

  /**
   * Empty is what keeps decision 008's bundled Chromium the default: the launch spreads this object, so
   * an installation with no settings file passes `launchPersistentContext` no browser option at all.
   */
  test("leaves the browser unconfigured without settings and carries what settings name", () => {
    expect(loadConfig({}, home).browser).toEqual({});
    expect(loadConfig({}, home, { debug: "none", browser: { channel: "chrome" } }).browser).toEqual({
      channel: "chrome",
    });
    expect(loadConfig({}, home, { debug: "none", browser: { executablePath: "/opt/chrome" } }).browser).toEqual({
      executablePath: "/opt/chrome",
    });
  });
});
