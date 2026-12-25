import { describe, expect, test } from "bun:test";
import {
  createModelFetcher,
  createProviderModelFetcher,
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
    expect(
      providerModelsUrl("openai", "https://opencode.ai/inference/go/openai/v1", "opencode-go"),
    ).toBe("https://opencode.ai/inference/go/v1/models");
    expect(providerModelsUrl("openai", "http://127.0.0.1:9/v1", "opencode-go")).toBe(
      "http://127.0.0.1:9/v1/models",
    );
    expect(
      providerModelsUrl("openai", "http://127.0.0.1:9/inference/go/openai/v1", "opencode-go"),
    ).toBe("http://127.0.0.1:9/inference/go/v1/models");
  });

  test("parses payload shapes, trims, sanitizes, caps, deduplicates and sorts ids", () => {
    expect(
      parseModelIds({ data: [{ id: " z-model " }, { id: "a-model" }, { id: "z-model" }, { name: "b" }] }),
    ).toEqual(["a-model", "b", "z-model"]);
    expect(parseModelIds({ models: ["m2", "m1", "m2"] })).toEqual(["m1", "m2"]);
    expect(parseModelIds(["s2", "s1"])).toEqual(["s1", "s2"]);
    expect(
      parseModelIds({
        data: [
          { id: "chat-model", type: "chat" },
          { id: "embed-model", type: "embedding" },
          { id: "decision-model", type: "decision" },
          { id: "typed-model", type: "model" },
          { id: "plain-model" },
        ],
      }),
    ).toEqual(["chat-model", "plain-model", "typed-model"]);
    expect(parseModelIds({ nope: true })).toEqual([]);
    expect(parseModelIds(null)).toEqual([]);
    const sanitized = parseModelIds({
      data: [{ id: "\u001b[31mclean\u0007model\n" }, { id: "x".repeat(400) }, { id: "   " }],
    });
    expect(sanitized[0]).toBe("cleanmodel");
    expect(sanitized).toHaveLength(2);
    expect(sanitized[1]?.length).toBe(256);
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

  test("lists OpenCode Go models from its /v1/models endpoint", async () => {
    let seenUrl = "";
    let seenAuth = "";
    const fetchImpl = fakeFetch((url, init) => {
      seenUrl = url;
      seenAuth = (init?.headers as Record<string, string>).Authorization ?? "";
      return new Response(
        JSON.stringify({
          data: [
            { id: "kimi-k3", type: "chat" },
            { id: "text-embedding-3-small", type: "embedding" },
            { id: "jev-1.16", type: "decision" },
            { id: "deepseek-v4.1-flash", type: "chat" },
          ],
        }),
        { status: 200 },
      );
    });
    const result = await listProviderModels({
      provider: "opencode-go",
      protocol: "openai",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      apiKey: "oc-key",
      fetchImpl,
    });
    expect(seenUrl).toBe("https://opencode.ai/inference/go/v1/models");
    expect(seenAuth).toBe("Bearer oc-key");
    expect(result).toEqual({
      models: ["deepseek-v4.1-flash", "kimi-k3"],
      total: 2,
      truncated: false,
    });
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
    const echoedSecret = "sk-super-secret-echoed";
    try {
      await listProviderModels({
        protocol: "openai",
        baseUrl: "http://mock/v1",
        apiKey: echoedSecret,
        fetchImpl: fakeFetch(
          () =>
            new Response(
              JSON.stringify({ error: { message: `Incorrect API key provided: ${echoedSecret}` } }),
              { status: 401 },
            ),
        ),
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(String(error)).toContain("[REDACTED]");
      expect(String(error)).not.toContain(echoedSecret);
    }
    const midController = new AbortController();
    const midAbort = listProviderModels({
      protocol: "openai",
      baseUrl: "http://mock/v1",
      fetchImpl: hangingFetch(),
      signal: midController.signal,
      timeoutMs: 1000,
    });
    setTimeout(() => midController.abort(), 10);
    await expect(midAbort).rejects.toThrow("model list request aborted");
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

  test("ModelCatalog keeps provider-specific model-list URLs separate in its cache", async () => {
    const urls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      urls.push(url);
      return new Response(JSON.stringify({ data: [{ id: `id-${urls.length}` }] }), { status: 200 });
    });
    const catalog = new ModelCatalog({ fetchImpl, ttlMs: 60_000 });
    const docsBase = "https://opencode.ai/inference/go/openai/v1";
    const go = await catalog.list({
      provider: "opencode-go",
      protocol: "openai",
      baseUrl: docsBase,
      apiKey: "same-key",
    });
    const generic = await catalog.list({
      protocol: "openai",
      baseUrl: docsBase,
      apiKey: "same-key",
    });
    expect(urls).toEqual([
      "https://opencode.ai/inference/go/v1/models",
      "https://opencode.ai/inference/go/openai/v1/models",
    ]);
    expect(go.models).toEqual(["id-1"]);
    expect(generic.models).toEqual(["id-2"]);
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

  test("ModelCatalog restarts after the owning waiter aborts and ignores aborted joiners", async () => {
    let calls = 0;
    const pending: Array<{ resolve: (response: Response) => void }> = [];
    const fetchImpl = fakeFetch((_url, init) => {
      calls++;
      return new Promise<Response>((resolve, reject) => {
        pending.push({ resolve });
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });
    const catalog = new ModelCatalog({ fetchImpl });

    const ownerAbort = new AbortController();
    const first = catalog.list({
      protocol: "openai",
      baseUrl: "http://mock/v1",
      apiKey: "owner",
      signal: ownerAbort.signal,
    });
    ownerAbort.abort();
    await expect(first).rejects.toThrow("model list request aborted");
    expect(calls).toBe(1);
    const retry = catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "owner" });
    expect(calls).toBe(2);
    pending[1]?.resolve(new Response(JSON.stringify({ data: [{ id: "fresh" }] }), { status: 200 }));
    expect((await retry).models).toEqual(["fresh"]);

    const shared = catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "joiner" });
    expect(calls).toBe(3);
    const joinerAbort = new AbortController();
    const joiner = catalog.list({
      protocol: "openai",
      baseUrl: "http://mock/v1",
      apiKey: "joiner",
      signal: joinerAbort.signal,
    });
    joinerAbort.abort();
    await expect(joiner).rejects.toThrow("model list request aborted");
    expect(calls).toBe(3);
    pending[2]?.resolve(new Response(JSON.stringify({ data: [{ id: "shared-still" }] }), { status: 200 }));
    expect((await shared).models).toEqual(["shared-still"]);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      catalog.list({
        protocol: "openai",
        baseUrl: "http://mock/v1",
        apiKey: "pre",
        signal: preAborted.signal,
      }),
    ).rejects.toThrow("model list request aborted");
    expect(calls).toBe(3);
  });

  test("parses model metadata (name/context/price) and filters non-chat types", async () => {
    const fetchImpl = fakeFetch(() =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "kimi-k3",
              type: "chat",
              name: "Kimi K3",
              limit: { context: 1048576, output: 1048576 },
              cost: { text: { input: { price: 3 }, output: { price: 15 } } },
            },
            {
              id: "free-model",
              type: "chat",
              name: "Free Model",
              cost: { text: { input: { price: 0 }, output: { price: 0 } } },
            },
            { id: "embed-x", type: "embedding", name: "Embed" },
          ],
        }),
        { status: 200 },
      ),
    );
    const result = await listProviderModels({
      provider: "opencode-go",
      protocol: "openai",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      fetchImpl,
    });
    expect(result.models).toEqual(["free-model", "kimi-k3"]);
    expect(result.metadata).toEqual({
      "kimi-k3": {
        name: "Kimi K3",
        contextLimit: 1048576,
        outputLimit: 1048576,
        inputPrice: 3,
        outputPrice: 15,
      },
      "free-model": {
        name: "Free Model",
        inputPrice: 0,
        outputPrice: 0,
      },
    });
  });

  test("model metadata maps are prototype-safe", async () => {
    const payload = {
      data: [
        { id: "constructor", type: "chat" },
        { id: "__proto__", type: "chat" },
        { id: "toString", type: "chat" },
        { id: "m1", type: "chat", limit: { context: 1000 } },
      ],
    };
    const result = await listProviderModels({
      protocol: "openai",
      baseUrl: "http://mock/v1",
      fetchImpl: fakeFetch(() => new Response(JSON.stringify(payload), { status: 200 })),
    });
    expect(result.models).toEqual(["__proto__", "constructor", "m1", "toString"]);
    expect(Object.getPrototypeOf(result.metadata)).toBeNull();
    expect(Object.hasOwn(result.metadata ?? {}, "constructor")).toBe(false);
    expect(Object.hasOwn(result.metadata ?? {}, "toString")).toBe(false);
    expect(result.metadata?.m1?.contextLimit).toBe(1000);
    expect(parseModelIds(payload)).toEqual(result.models);
  });

  test("ModelCatalog refresh removes stale context limits", async () => {
    let calls = 0;
    const fetchImpl = fakeFetch(() => {
      calls++;
      return new Response(
        JSON.stringify({
          data: [
            calls === 1
              ? { id: "m1", type: "chat", limit: { context: 1000 } }
              : { id: "m1", type: "chat" },
          ],
        }),
        { status: 200 },
      );
    });
    const catalog = new ModelCatalog({ fetchImpl, ttlMs: 60_000 });
    await catalog.list({ provider: "p", protocol: "openai", baseUrl: "http://mock/v1" });
    expect(catalog.contextLimit("p", "http://mock/v1", "m1")).toBe(1000);
    await catalog.list({
      provider: "p",
      protocol: "openai",
      baseUrl: "http://mock/v1",
      refresh: true,
    });
    expect(catalog.contextLimit("p", "http://mock/v1", "m1")).toBeUndefined();
  });

  test("ModelCatalog refresh bypasses cache and remembers context limits", async () => {
    let calls = 0;
    const fetchImpl = fakeFetch(() => {
      calls++;
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "kimi-k3",
              type: "chat",
              name: calls === 1 ? "Kimi K3" : "Kimi K3 Updated",
              limit: { context: 1048576 },
            },
          ],
        }),
        { status: 200 },
      );
    });
    const catalog = new ModelCatalog({ fetchImpl, ttlMs: 60_000 });
    const baseUrl = "https://opencode.ai/inference/go/openai/v1";
    const first = await catalog.list({
      provider: "opencode-go",
      protocol: "openai",
      baseUrl,
      apiKey: "key",
    });
    expect(calls).toBe(1);
    expect(first.metadata?.["kimi-k3"]?.name).toBe("Kimi K3");
    expect(catalog.contextLimit("opencode-go", baseUrl, "kimi-k3")).toBe(1048576);
    expect(catalog.contextLimit("other", baseUrl, "kimi-k3")).toBeUndefined();
    const cached = await catalog.list({
      provider: "opencode-go",
      protocol: "openai",
      baseUrl,
      apiKey: "key",
    });
    expect(cached).toBe(first);
    expect(calls).toBe(1);
    const refreshed = await catalog.list({
      provider: "opencode-go",
      protocol: "openai",
      baseUrl,
      apiKey: "key",
      refresh: true,
    });
    expect(calls).toBe(2);
    expect(refreshed.metadata?.["kimi-k3"]?.name).toBe("Kimi K3 Updated");

    let fetchCalls = 0;
    const refreshFetcher = createProviderModelFetcher(
      new ModelCatalog({
        fetchImpl: fakeFetch(() => {
          fetchCalls++;
          return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
        }),
      }),
      () => ({
        name: "opencode-go",
        protocol: "openai" as const,
        baseUrl,
        apiKey: "key",
      }),
    );
    await refreshFetcher("opencode-go");
    await refreshFetcher("opencode-go");
    expect(fetchCalls).toBe(1);
    await refreshFetcher("opencode-go", undefined, { refresh: true });
    expect(fetchCalls).toBe(2);
  });

  test("createProviderModelFetcher resolves the active profile and passes provider/key", async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const fetchImpl = fakeFetch((url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url, auth: headers.Authorization });
      return new Response(
        JSON.stringify({ data: [{ id: "kimi-k3" }, { id: "deepseek-v4.1-flash" }] }),
        { status: 200 },
      );
    });
    const catalog = new ModelCatalog({ fetchImpl, ttlMs: 60_000 });
    const fetchModels = createProviderModelFetcher(catalog, (providerName) => {
      if (providerName === "opencode-go") {
        return {
          name: "opencode-go",
          protocol: "openai" as const,
          baseUrl: "https://opencode.ai/inference/go/openai/v1",
          apiKey: "oc-key",
        };
      }
      return {
        name: providerName,
        protocol: "openai" as const,
        baseUrl: "http://localhost:1234/v1",
        apiKey: "",
      };
    });
    const result = await fetchModels("opencode-go");
    expect(result.models).toEqual(["deepseek-v4.1-flash", "kimi-k3"]);
    expect(seen).toEqual([
      { url: "https://opencode.ai/inference/go/v1/models", auth: "Bearer oc-key" },
    ]);
    const keyless = await fetchModels("local");
    expect(keyless.models).toEqual(["deepseek-v4.1-flash", "kimi-k3"]);
    expect(seen[1]).toEqual({ url: "http://localhost:1234/v1/models", auth: undefined });
  });

  test("ModelCatalog bounds cache entries and createModelFetcher resolves env keys safely", async () => {
    let calls = 0;
    const seenAuth: Array<string | undefined> = [];
    const fetchImpl = fakeFetch((_url, init) => {
      calls++;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth.push(headers.Authorization);
      return new Response(JSON.stringify({ data: [{ id: `m${calls}` }] }), { status: 200 });
    });
    const catalog = new ModelCatalog({ fetchImpl, ttlMs: 60_000 });
    for (let index = 0; index < 33; index++) {
      await catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: `key-${index}` });
    }
    expect(calls).toBe(33);
    await catalog.list({ protocol: "openai", baseUrl: "http://mock/v1", apiKey: "key-0" });
    expect(calls).toBe(34);

    const envCatalog = new ModelCatalog({ fetchImpl, ttlMs: 60_000 });
    const fetcher = createModelFetcher(envCatalog, {
      ACME_KEY: "  explicit-key  ",
      ACME_API_KEY: "  derived-key  ",
      WHITE_KEY: "   ",
      LOCAL_API_KEY: "   ",
    });
    seenAuth.length = 0;
    await fetcher({
      name: "acme",
      protocol: "openai",
      baseUrl: "http://mock/v1",
      apiKeyEnv: "ACME_KEY",
    });
    expect(seenAuth.at(-1)).toBe("Bearer explicit-key");
    await fetcher({
      name: "acme",
      protocol: "openai",
      baseUrl: "http://mock/v1",
      apiKeyEnv: "   ",
    });
    expect(seenAuth.at(-1)).toBe("Bearer derived-key");
    const beforeMissing = calls;
    await expect(
      fetcher({
        name: "acme",
        protocol: "openai",
        baseUrl: "http://mock/v1",
        apiKeyEnv: "MISSING_KEY",
      }),
    ).rejects.toThrow("missing MISSING_KEY in environment");
    const whiteFetcher = createModelFetcher(new ModelCatalog({ fetchImpl }), { WHITE_KEY: "   " });
    await expect(
      whiteFetcher({
        name: "white",
        protocol: "openai",
        baseUrl: "http://white/v1",
        apiKeyEnv: "WHITE_KEY",
      }),
    ).rejects.toThrow("missing WHITE_KEY in environment");
    expect(calls).toBe(beforeMissing);
    await expect(
      fetcher({
        name: "openai",
        protocol: "openai",
        baseUrl: "http://builtin/v1",
        apiKeyEnv: "ACME_KEY",
      }),
    ).rejects.toThrow("built-in provider name");
    expect(calls).toBe(beforeMissing);
    await fetcher({
      name: "openai",
      protocol: "openai",
      baseUrl: "http://mock/v1",
      apiKey: "  preset-key  ",
    });
    expect(seenAuth.at(-1)).toBe("Bearer preset-key");
    let dynamicEnv: Record<string, string | undefined> = { ACME_KEY: "first-key" };
    const dynamicFetcher = createModelFetcher(new ModelCatalog({ fetchImpl }), () => dynamicEnv);
    await dynamicFetcher({
      name: "acme",
      protocol: "openai",
      baseUrl: "http://dynamic/v1",
      apiKeyEnv: "ACME_KEY",
    });
    expect(seenAuth.at(-1)).toBe("Bearer first-key");
    dynamicEnv = { ACME_KEY: "second-key" };
    await dynamicFetcher({
      name: "acme",
      protocol: "openai",
      baseUrl: "http://dynamic/v1",
      apiKeyEnv: "ACME_KEY",
    });
    expect(seenAuth.at(-1)).toBe("Bearer second-key");
    const keyless = createModelFetcher(new ModelCatalog({ fetchImpl }), { LOCAL_API_KEY: "   " });
    await keyless({ name: "local", protocol: "openai", baseUrl: "http://local/v1" });
    expect(seenAuth.at(-1)).toBeUndefined();
  });
});
