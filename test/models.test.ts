import { describe, expect, test } from "bun:test";
import {
  listProviderModels,
  ModelCatalog,
  parseModelIds,
  providerModelsUrl,
} from "../src/models.ts";

type FetchInput = Parameters<typeof fetch>[0];

function fakeFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): typeof fetch {
  return (async (input: FetchInput, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch;
}

function hangingFetch(): typeof fetch {
  return fakeFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
}

describe("provider model listing", () => {
  test("builds OpenAI-compatible and Anthropic model URLs", () => {
    expect(providerModelsUrl("openai", "https://api.example.com/v1/")).toBe(
      "https://api.example.com/v1/models",
    );
    expect(providerModelsUrl("openai", "http://localhost:1234/v1")).toBe(
      "http://localhost:1234/v1/models",
    );
    expect(providerModelsUrl("anthropic", "https://api.anthropic.com")).toBe(
      "https://api.anthropic.com/v1/models?limit=100",
    );
    expect(providerModelsUrl("anthropic", "https://proxy.test/v1/")).toBe(
      "https://proxy.test/v1/models?limit=100",
    );
  });

  test("parses payload shapes, trims, deduplicates and sorts ids", () => {
    expect(
      parseModelIds({ data: [{ id: " z-model " }, { id: "a-model" }, { id: "z-model" }, { name: "b" }] }),
    ).toEqual(["a-model", "b", "z-model"]);
    expect(parseModelIds({ models: ["m2", "m1", "m2"] })).toEqual(["m1", "m2"]);
    expect(parseModelIds(["s2", "s1"])).toEqual(["s1", "s2"]);
    expect(parseModelIds({ nope: true })).toEqual([]);
    expect(parseModelIds(null)).toEqual([]);
  });

  test("lists OpenAI-compatible models with bearer auth, sorting and caps", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenUserAgent = "";
    const fetchImpl = fakeFetch(async (url, init) => {
      seenUrl = url;
      const headers = init?.headers as Record<string, string>;
      seenAuth = headers.Authorization ?? "";
      seenUserAgent = headers["User-Agent"] ?? "";
      return new Response(
        JSON.stringify({ data: [{ id: "z-model" }, { id: "a-model" }, { id: "m-model" }] }),
        { status: 200 },
      );
    });
    const result = await listProviderModels({
      protocol: "openai",
      baseUrl: "http://mock/v1",
      apiKey: "secret-key",
      fetchImpl,
      maxModels: 2,
    });
    expect(seenUrl).toBe("http://mock/v1/models");
    expect(seenAuth).toBe("Bearer secret-key");
    expect(seenUserAgent).toMatch(/^kern\//);
    expect(result).toEqual({ models: ["a-model", "m-model"], total: 3, truncated: true });
  });

  test("lists Anthropic models with x-api-key and anthropic-version headers", async () => {
    let seenUrl = "";
    let seenKey = "";
    let seenVersion = "";
    let seenAuth = "";
    const fetchImpl = fakeFetch(async (url, init) => {
      seenUrl = url;
      const headers = init?.headers as Record<string, string>;
      seenKey = headers["x-api-key"] ?? "";
      seenVersion = headers["anthropic-version"] ?? "";
      seenAuth = headers.Authorization ?? "";
      return new Response(JSON.stringify({ data: [{ id: "claude-b" }, { id: "claude-a" }] }), { status: 200 });
    });
    const result = await listProviderModels({
      protocol: "anthropic",
      baseUrl: "https://anthropic.mock",
      apiKey: "anth-key",
      fetchImpl,
    });
    expect(seenUrl).toBe("https://anthropic.mock/v1/models?limit=100");
    expect(seenKey).toBe("anth-key");
    expect(seenVersion).toBe("2023-06-01");
    expect(seenAuth).toBe("");
    expect(result).toEqual({ models: ["claude-a", "claude-b"], total: 2, truncated: false });
  });

  test("rejects oversized responses, timeouts, aborts and HTTP errors safely", async () => {
    await expect(
      listProviderModels({
        protocol: "openai",
        baseUrl: "http://mock/v1",
        fetchImpl: fakeFetch(() => new Response('{"data":[{"id":"a"}]}', { status: 200 })),
        maxBytes: 8,
      }),
    ).rejects.toThrow("too large");

    await expect(
      listProviderModels({
        protocol: "openai",
        baseUrl: "http://mock/v1",
        fetchImpl: hangingFetch(),
        timeoutMs: 10,
      }),
    ).rejects.toThrow("timed out after 10ms");

    const controller = new AbortController();
    controller.abort();
    await expect(
      listProviderModels({
        protocol: "openai",
        baseUrl: "http://mock/v1",
        fetchImpl: hangingFetch(),
        signal: controller.signal,
      }),
    ).rejects.toThrow("model list request aborted");

    await expect(
      listProviderModels({
        protocol: "openai",
        baseUrl: "http://mock/v1",
        apiKey: "top-secret",
        fetchImpl: fakeFetch(
          () => new Response(JSON.stringify({ error: { message: "bad key\x1b[31m" } }), { status: 401 }),
        ),
      }),
    ).rejects.toThrow("model list rejected the API key (401): bad key");
    await expect(
      listProviderModels({
        protocol: "openai",
        baseUrl: "http://mock/v1",
        fetchImpl: fakeFetch(() => new Response("oops", { status: 500 })),
      }),
    ).rejects.toThrow("model list request failed (500)");
    await expect(
      listProviderModels({
        protocol: "openai",
        baseUrl: "http://mock/v1",
        fetchImpl: fakeFetch(() => new Response("not json", { status: 200 })),
      }),
    ).rejects.toThrow("not valid JSON");
    await expect(
      listProviderModels({
        protocol: "openai",
        baseUrl: "http://mock/v1",
        fetchImpl: fakeFetch(() => new Response(JSON.stringify({ data: [] }), { status: 200 })),
      }),
    ).rejects.toThrow("provider returned no models");
  });

  test("ModelCatalog caches per credential/base URL with TTL and retries failures", async () => {
    let calls = 0;
    let now = 1000;
    let fail = false;
    const fetchImpl = fakeFetch(async (_url, init) => {
      calls++;
      if (fail) throw new Error("network down");
      const auth = (init?.headers as Record<string, string>).Authorization ?? "";
      return new Response(JSON.stringify({ data: [{ id: auth === "Bearer key2" ? "m2" : "m1" }] }), {
        status: 200,
      });
    });
    const catalog = new ModelCatalog({
      fetchImpl,
      ttlMs: 100,
      now: () => now,
    });
    expect((await catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "key1" })).models).toEqual([
      "m1",
    ]);
    expect(calls).toBe(1);
    expect((await catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "key1" })).models).toEqual([
      "m1",
    ]);
    expect(calls).toBe(1);
    expect((await catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "key2" })).models).toEqual([
      "m2",
    ]);
    expect(calls).toBe(2);

    now = 1200;
    expect((await catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "key1" })).models).toEqual([
      "m1",
    ]);
    expect(calls).toBe(3);

    fail = true;
    await expect(
      catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "key3" }),
    ).rejects.toThrow("network down");
    fail = false;
    expect((await catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "key3" })).models).toEqual([
      "m1",
    ]);
    expect(calls).toBe(5);
  });

  test("ModelCatalog deduplicates concurrent fetches for the same key", async () => {
    let calls = 0;
    let resolveFetch: ((response: Response) => void) | undefined;
    const catalog = new ModelCatalog({
      fetchImpl: fakeFetch(
        () =>
          new Promise<Response>((resolve) => {
            calls++;
            resolveFetch = resolve;
          }),
      ),
    });
    const first = catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "same" });
    const second = catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "same" });
    expect(calls).toBe(1);
    resolveFetch?.(new Response(JSON.stringify({ data: [{ id: "shared" }] }), { status: 200 }));
    const [a, b] = await Promise.all([first, second]);
    expect(a.models).toEqual(["shared"]);
    expect(b).toEqual(a);
    expect(calls).toBe(1);
  });
});
