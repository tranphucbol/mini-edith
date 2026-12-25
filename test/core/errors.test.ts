import { describe, expect, test } from "bun:test";
import { MiniEdithError, isMiniEdithErrorCode, requireConfirmation } from "@/core/errors.ts";

describe("MiniEdithError", () => {
  test("keeps the CLI message and carries only the details it was given", () => {
    const cause = new Error("socket closed");
    const error = new MiniEdithError("CHATGPT_NOT_RUNNING", "mini-edith chatgpt serve is not running.", {
      area: "chatgpt",
      cause,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("mini-edith chatgpt serve is not running.");
    expect(error.name).toBe("MiniEdithError");
    expect(error.cause).toBe(cause);
    expect(error).toMatchObject({ code: "CHATGPT_NOT_RUNNING", area: "chatgpt" });
    expect(Object.keys(new MiniEdithError("BUSY", "busy"))).not.toContain("area");
  });

  test("knows its own codes and nothing inherited", () => {
    expect(isMiniEdithErrorCode("BUSY")).toBe(true);
    expect(isMiniEdithErrorCode("toString")).toBe(false);
    expect(isMiniEdithErrorCode(undefined)).toBe(false);
  });

  test("refuses anything but an explicit true confirmation", () => {
    for (const confirmed of [undefined, false, "true", 1]) {
      expect(() => requireConfirmation(confirmed, "Write requires explicit confirmation", "probe")).toThrow(
        new MiniEdithError("CONFIRMATION_REQUIRED", "Write requires explicit confirmation"),
      );
    }
    expect(() => requireConfirmation(true, "unused")).not.toThrow();
  });
});
