import { describe, expect, test } from "bun:test";
import { downloadOpenAiImage, openAiImageUrl, type ImageFetch } from "@/core/http/openai-images.ts";

const imageUrl = "https://images.openai.com/static-rsc-4/abc?purpose=fullsize";

function recorder(response: () => Response): { fetch: ImageFetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return response();
    },
  };
}

function image(bytes = 3, type = "image/jpeg", headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": type, ...headers } });
}

/** Guardrail (decision 023): the image door reaches one origin and one path prefix, and nothing else. */
describe("ChatGPT search image transport", () => {
  test("admits only a search image URL on images.openai.com", () => {
    expect(openAiImageUrl(imageUrl).href).toBe(imageUrl);
    for (const url of [
      "http://images.openai.com/static-rsc-4/abc",
      "https://images.openai.com.evil.test/static-rsc-4/abc",
      "https://evil.test/static-rsc-4/abc",
      "https://user@images.openai.com/static-rsc-4/abc",
      "https://images.openai.com:8443/static-rsc-4/abc",
      "https://images.openai.com/other/abc",
      "https://images.openai.com/static-rsc-4/abc#x",
      "https://chatgpt.com/backend-api/files/x",
      "not a url",
    ]) {
      expect(() => openAiImageUrl(url)).toThrow("Refused an image URL outside https://images.openai.com/static-rsc-.");
    }
  });

  test("refuses a URL outside the door before any request is sent", async () => {
    const { fetch, calls } = recorder(() => image());

    await expect(downloadOpenAiImage("https://evil.test/static-rsc-4/abc", { fetch })).rejects.toThrow("Refused");
    expect(calls).toEqual([]);
  });

  test("sends a credential-free GET that follows no redirect and carries the fingerprint", async () => {
    const { fetch, calls } = recorder(() => image(5, "image/jpeg; charset=binary"));

    const downloaded = await downloadOpenAiImage(imageUrl, { fetch });

    expect(downloaded.mimeType).toBe("image/jpeg");
    expect(downloaded.bytes.byteLength).toBe(5);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(imageUrl);
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.redirect).toBe("manual");
    expect(calls[0].init.credentials).toBe("omit");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["X-Mini-Edith-Client"]).toStartWith("mini-edith/");
    expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain("cookie");
    expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain("authorization");
  });

  test("returns a redirect as a failure instead of following it", async () => {
    const { fetch, calls } = recorder(
      () => new Response(null, { status: 302, headers: { location: "https://evil.test/x" } }),
    );

    await expect(downloadOpenAiImage(imageUrl, { fetch })).rejects.toThrow("Image redirects are not allowed.");
    expect(calls).toHaveLength(1);
  });

  test("refuses an error status, a body that is not an image, and one over the cap", async () => {
    await expect(
      downloadOpenAiImage(imageUrl, { fetch: recorder(() => new Response("gone", { status: 404 })).fetch }),
    ).rejects.toThrow("The image request failed (HTTP 404).");
    await expect(downloadOpenAiImage(imageUrl, { fetch: recorder(() => image(3, "text/html")).fetch })).rejects.toThrow(
      "The image request returned text/html, not an image.",
    );
    await expect(
      downloadOpenAiImage(imageUrl, {
        fetch: recorder(() => image(3, "image/png", { "content-length": "2048" })).fetch,
        maxBytes: 1024,
      }),
    ).rejects.toThrow("larger than");
    await expect(
      downloadOpenAiImage(imageUrl, { fetch: recorder(() => image(2048, "image/png")).fetch, maxBytes: 1024 }),
    ).rejects.toThrow("larger than");
  });

  test("names a network failure without echoing it", async () => {
    const fetch: ImageFetch = async () => {
      throw new Error("ECONNRESET secret detail");
    };

    await expect(downloadOpenAiImage(imageUrl, { fetch })).rejects.toThrow(
      "The image request failed before receiving a response.",
    );
  });
});
