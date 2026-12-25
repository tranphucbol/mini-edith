import { describe, expect, test } from "bun:test";
import { loadSettings, parseJsonc, resolveSettingsPath, type SettingsFileSystem } from "@/core/settings.ts";

const home = "/home/tester";

function fakeFileSystem(files: Record<string, string>): SettingsFileSystem {
  return {
    exists: (path) => Object.hasOwn(files, path),
    readFile: (path) => {
      if (!Object.hasOwn(files, path)) throw new Error(`ENOENT: ${path}`);
      return files[path];
    },
  };
}

describe("resolveSettingsPath", () => {
  test("defaults to ~/.config/mini-edith.jsonc", () => {
    expect(resolveSettingsPath({}, home)).toBe("/home/tester/.config/mini-edith.jsonc");
  });

  test("joins XDG_CONFIG_HOME with mini-edith.jsonc", () => {
    expect(resolveSettingsPath({ XDG_CONFIG_HOME: "/xdg" }, home)).toBe("/xdg/mini-edith.jsonc");
  });

  test("lets MINI_EDITH_CONFIG outrank XDG_CONFIG_HOME and name the path itself", () => {
    expect(resolveSettingsPath({ MINI_EDITH_CONFIG: "/explicit/settings.jsonc", XDG_CONFIG_HOME: "/xdg" }, home)).toBe(
      "/explicit/settings.jsonc",
    );
  });

  test("ignores a blank value in either variable", () => {
    expect(resolveSettingsPath({ MINI_EDITH_CONFIG: "  ", XDG_CONFIG_HOME: "/xdg" }, home)).toBe(
      "/xdg/mini-edith.jsonc",
    );
    expect(resolveSettingsPath({ MINI_EDITH_CONFIG: "", XDG_CONFIG_HOME: "  " }, home)).toBe(
      "/home/tester/.config/mini-edith.jsonc",
    );
  });
});

describe("loadSettings", () => {
  test("returns silent defaults when no file exists", () => {
    const fs = fakeFileSystem({});
    expect(loadSettings({}, home, fs)).toEqual({ debug: "none" });
  });

  test("reads the file named by MINI_EDITH_CONFIG", () => {
    const fs = fakeFileSystem({ "/explicit/mini-edith.jsonc": '{"debug": "direct"}' });
    const settings = loadSettings({ MINI_EDITH_CONFIG: "/explicit/mini-edith.jsonc" }, home, fs);
    expect(settings).toEqual({ debug: "direct" });
  });

  test("parses line comments, block comments, and trailing commas", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    const fs = fakeFileSystem({
      [path]: [
        "{",
        "  // line comment",
        '  "debug": "direct", /* block comment */',
        '  "fingerprint": false,',
        "}",
      ].join("\n"),
    });
    const settings = loadSettings({}, home, fs);
    expect(settings.debug).toBe("direct");
    expect(settings.fingerprint).toBe(false);
  });

  test("throws naming the path when the file cannot be read", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    const fs: SettingsFileSystem = {
      exists: (candidate) => candidate === path,
      readFile: () => {
        throw new Error("EACCES: permission denied");
      },
    };
    expect(() => loadSettings({}, home, fs)).toThrow(/permission denied/);
  });

  test("throws when the parsed root is not an object", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    for (const text of ["[]", '"x"', "42"]) {
      const fs = fakeFileSystem({ [path]: text });
      expect(() => loadSettings({}, home, fs)).toThrow(`${path}: expected a JSON object`);
    }
  });

  test("throws on invalid JSON after removing comments", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    const fs = fakeFileSystem({ [path]: "{ not json " });
    expect(() => loadSettings({}, home, fs)).toThrow(/invalid JSON after removing comments/);
  });

  test("never reads another tool's settings file or variable", () => {
    const fs = fakeFileSystem({
      "/home/tester/.config/other.jsonc": '{"debug": "direct"}',
      "/explicit/other.jsonc": '{"debug": "both"}',
    });
    expect(loadSettings({ OTHER_CONFIG: "/explicit/other.jsonc" }, home, fs)).toEqual({ debug: "none" });
  });

  test("validates the fingerprint key", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    expect(loadSettings({}, home, fakeFileSystem({ [path]: '{"fingerprint": false}' })).fingerprint).toBe(false);
    expect(loadSettings({}, home, fakeFileSystem({ [path]: "{}" })).fingerprint).toBeUndefined();
    expect(() => loadSettings({}, home, fakeFileSystem({ [path]: '{"fingerprint": "no"}' }))).toThrow(
      `${path}: "fingerprint" must be true or false`,
    );
  });

  test("throws naming an unknown key", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    const fs = fakeFileSystem({ [path]: '{"unknownThing": true}' });
    expect(() => loadSettings({}, home, fs)).toThrow(`${path}: unknown key "unknownThing"`);
  });

  test("accepts each of the four debug modes", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    for (const mode of ["none", "direct", "file", "both"] as const) {
      expect(loadSettings({}, home, fakeFileSystem({ [path]: `{"debug": "${mode}"}` })).debug).toBe(mode);
    }
  });

  // A settings file fails every command until it is edited, so the message names the mode to
  // write instead of a boolean rather than reporting a type error.
  test("rejects a boolean naming the mode to write instead, the path, and the key", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    expect(() => loadSettings({}, home, fakeFileSystem({ [path]: '{"debug": true}' }))).toThrow(
      `${path}: "debug" must be one of "none", "direct", "file", "both" (was true — use "direct")`,
    );
    expect(() => loadSettings({}, home, fakeFileSystem({ [path]: '{"debug": false}' }))).toThrow(
      `${path}: "debug" must be one of "none", "direct", "file", "both" (was false — use "none")`,
    );
    expect(() => loadSettings({}, home, fakeFileSystem({ [path]: '{"debug": "loud"}' }))).toThrow(
      `${path}: "debug" must be one of "none", "direct", "file", "both"`,
    );
  });

  test("validates the debugLevel key", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    for (const level of ["error", "warn", "info", "debug", "trace"] as const) {
      expect(loadSettings({}, home, fakeFileSystem({ [path]: `{"debugLevel": "${level}"}` })).debugLevel).toBe(level);
    }
    expect(() => loadSettings({}, home, fakeFileSystem({ [path]: '{"debugLevel": "chatty"}' }))).toThrow(
      `${path}: "debugLevel" must be one of "error", "warn", "info", "debug", "trace"`,
    );
    expect(() => loadSettings({}, home, fakeFileSystem({ [path]: '{"debugLevel": 3}' }))).toThrow(
      `${path}: "debugLevel" must be one of "error", "warn", "info", "debug", "trace"`,
    );
    expect(loadSettings({}, home, fakeFileSystem({ [path]: "{}" })).debugLevel).toBeUndefined();
  });

  test("reads a browser channel", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    const fs = fakeFileSystem({ [path]: '{"browser": {"channel": "chrome"}}' });
    expect(loadSettings({}, home, fs).browser).toEqual({ channel: "chrome" });
  });

  test("reads a browser executablePath, expanding a leading ~", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    const binary = "/home/tester/browsers/chrome";
    const fs: SettingsFileSystem = {
      exists: (candidate) => candidate === path || candidate === binary,
      readFile: () => '{"browser": {"executablePath": "~/browsers/chrome"}}',
    };
    expect(loadSettings({}, home, fs).browser).toEqual({ executablePath: binary });
  });

  test("resolves a relative executablePath against the settings file's directory, not process.cwd()", () => {
    const path = "/some/other/dir/mini-edith.jsonc";
    const binary = "/some/other/dir/chrome";
    const fs: SettingsFileSystem = {
      exists: (candidate) => candidate === path || candidate === binary,
      readFile: () => '{"browser": {"executablePath": "chrome"}}',
    };
    expect(loadSettings({ MINI_EDITH_CONFIG: path }, home, fs).browser).toEqual({ executablePath: binary });
  });

  test("leaves browser undefined when the file names no browser", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    expect(loadSettings({}, home, fakeFileSystem({ [path]: "{}" })).browser).toBeUndefined();
    expect(loadSettings({}, home, fakeFileSystem({ [path]: '{"browser": {}}' })).browser).toBeUndefined();
  });

  test("rejects a browser value that is not an object, and an unknown key inside it", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    expect(() => loadSettings({}, home, fakeFileSystem({ [path]: '{"browser": "chrome"}' }))).toThrow(
      `${path}: "browser" must be an object`,
    );
    expect(() => loadSettings({}, home, fakeFileSystem({ [path]: '{"browser": {"args": []}}' }))).toThrow(
      `${path}: "browser" has unknown key "args"`,
    );
  });

  test("refuses a browser block setting both an executablePath and a channel", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    const fs = fakeFileSystem({ [path]: '{"browser": {"channel": "chrome", "executablePath": "/bin/chrome"}}' });
    expect(() => loadSettings({}, home, fs)).toThrow(
      `${path}: "browser" must set either "executablePath" or "channel", not both`,
    );
  });

  test("refuses a channel outside the Chromium family, naming the accepted values", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    for (const value of ['"firefox"', '"Chrome"', "3"]) {
      expect(() => loadSettings({}, home, fakeFileSystem({ [path]: `{"browser": {"channel": ${value}}}` }))).toThrow(
        `${path}: "browser.channel" must be one of: chromium, chrome, chrome-beta, chrome-dev, chrome-canary, msedge, msedge-beta, msedge-dev, msedge-canary`,
      );
    }
  });

  test("refuses an empty executablePath and one that does not exist", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    expect(() => loadSettings({}, home, fakeFileSystem({ [path]: '{"browser": {"executablePath": "  "}}' }))).toThrow(
      `${path}: "browser.executablePath" must be a non-empty string`,
    );
    const fs: SettingsFileSystem = {
      exists: (candidate) => candidate === path,
      readFile: () => '{"browser": {"executablePath": "/opt/missing/chrome"}}',
    };
    expect(() => loadSettings({}, home, fs)).toThrow(
      `${path}: "browser.executablePath" path does not exist: /opt/missing/chrome`,
    );
  });

  // An application bundle exists as a directory, so it passes the existence check and then fails inside
  // Playwright naming neither this file nor this key.
  test("refuses a macOS application bundle, naming the binary inside it", () => {
    const path = "/home/tester/.config/mini-edith.jsonc";
    const bundle = "/Applications/Google Chrome.app";
    const fs: SettingsFileSystem = {
      exists: (candidate) => candidate === path || candidate === bundle,
      readFile: () => `{"browser": {"executablePath": "${bundle}"}}`,
    };
    expect(() => loadSettings({}, home, fs)).toThrow(
      `${path}: "browser.executablePath" must name the binary inside the bundle, as ${bundle}/Contents/MacOS/<name>`,
    );
  });
});

describe("parseJsonc", () => {
  test("strips line and block comments and trailing commas", () => {
    const text = ["{", "  // comment", '  "a": 1, /* block */', '  "b": [1, 2,],', "}"].join("\n");
    expect(parseJsonc(text, "test.jsonc")).toEqual({ a: 1, b: [1, 2] });
  });

  test("leaves comment-like sequences inside strings untouched", () => {
    const text = '{"a": "http://example.com/* not a comment */"}';
    expect(parseJsonc(text, "test.jsonc")).toEqual({ a: "http://example.com/* not a comment */" });
  });

  test("preserves escaped quotes inside strings", () => {
    const text = '{"a": "she said \\"hi\\" // not a comment"}';
    expect(parseJsonc(text, "test.jsonc")).toEqual({ a: 'she said "hi" // not a comment' });
  });
});
