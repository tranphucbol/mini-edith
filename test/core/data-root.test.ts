import { describe, expect, test } from "bun:test";
import { resolveDataRoot } from "@/core/data-root.ts";

const home = "/home/tester";

describe("resolveDataRoot", () => {
  test("defaults to the XDG data directory in the home directory", () => {
    expect(resolveDataRoot({}, home)).toBe("/home/tester/.local/share/mini-edith");
  });

  test("joins XDG_DATA_HOME with the application directory", () => {
    expect(resolveDataRoot({ XDG_DATA_HOME: "/data" }, home)).toBe("/data/mini-edith");
  });

  test("lets MINI_EDITH_DATA_HOME outrank XDG_DATA_HOME and name the root itself", () => {
    expect(resolveDataRoot({ MINI_EDITH_DATA_HOME: "/explicit/mini-edith", XDG_DATA_HOME: "/data" }, home)).toBe(
      "/explicit/mini-edith",
    );
  });

  test("ignores a blank value in either variable", () => {
    expect(resolveDataRoot({ MINI_EDITH_DATA_HOME: "  ", XDG_DATA_HOME: "/data" }, home)).toBe("/data/mini-edith");
    expect(resolveDataRoot({ MINI_EDITH_DATA_HOME: "", XDG_DATA_HOME: "  " }, home)).toBe(
      "/home/tester/.local/share/mini-edith",
    );
  });

  // Another tool may be configured through these, and mini-edith must never open its profile.
  test("ignores variables without its own prefix", () => {
    expect(resolveDataRoot({ DATA_HOME: "/other", OTHER_DATA_HOME: "/other/browser" }, home)).toBe(
      "/home/tester/.local/share/mini-edith",
    );
  });
});
