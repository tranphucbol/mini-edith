import { describe, expect, test } from "bun:test";
import {
  conversationFromUrl,
  isUnusualTrafficPage,
  modelNameFromLabel,
  promptLetters,
  signInUrl,
} from "@/browser/gemini.ts";

describe("Gemini browser helpers", () => {
  test("names a picker label without its version", () => {
    expect(modelNameFromLabel("3.5 Flash-Lite")).toBe("flash-lite");
    expect(modelNameFromLabel("4 Hydrogen")).toBe("hydrogen");
    expect(modelNameFromLabel("3.1 Pro")).toBe("pro");
    expect(modelNameFromLabel(" 4 Flash Lite ")).toBe("flash-lite");
    expect(modelNameFromLabel("2.5.1 Deep Think")).toBe("deep-think");
    expect(modelNameFromLabel("Argon")).toBe("argon");
  });

  test("reads the conversation id from an app URL", () => {
    expect(conversationFromUrl("https://gemini.google.com/app/a100000000000001")).toBe("c_a100000000000001");
    expect(conversationFromUrl("https://gemini.google.com/app/a100000000000001?hl=vi")).toBe("c_a100000000000001");
    expect(conversationFromUrl("https://gemini.google.com/app")).toBeUndefined();
  });

  test("signs in on Google's own page and returns to Gemini", () => {
    expect(signInUrl).toBe("https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp");
  });

  test("recognizes Google's unusual-traffic page", () => {
    expect(isUnusualTrafficPage("https://www.google.com/sorry/index?continue=https://gemini.google.com/app")).toBe(
      true,
    );
    expect(isUnusualTrafficPage("https://gemini.google.com/app")).toBe(false);
    expect(isUnusualTrafficPage("not a url")).toBe(false);
  });

  test("compares prompts on letters and digits only", () => {
    expect(promptLetters("Reply with: *pong*!\nThanks")).toBe("replywithpongthanks");
    expect(promptLetters("Réponse: ça va, señor")).toBe("réponseçavaseñor");
  });
});
