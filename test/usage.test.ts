import { describe, expect, test } from "bun:test";
import {
  fetchOpenCodeGoUsage,
  formatUsageCompact,
  formatUsageCountdown,
  formatUsageDetail,
  openCodeGoUsageUrl,
  parseOpenCodeGoUsage,
  OPENCODE_GO_USAGE_URL,
} from "../src/usage.ts";

const payload = {
  usage: {
    rolling: { status: "ok", percent: 98, resetsAt: "2026-12-25T12:00:00.000Z" },
    weekly: { status: "ok", percent: 62, resetsAt: "2026-12-28T00:00:00.000Z" },
    monthly: { status: "rate-limited", percent: 100, resetsAt: "2027-01-08T00:00:00.000Z" },
  },
};

describe("OpenCode Go usage formatting", () => {
  test("parses remaining percentages, resets and rate limits", () => {
    const snapshot = parseOpenCodeGoUsage(payload, 1000);
    expect(snapshot).toBeDefined();
    expect(snapshot?.limited).toBe(true);
    expect(snapshot?.windows).toEqual([
      {
        key: "rolling",
        label: "5h",
        usedPercent: 98,
        remainingPercent: 2,
        status: "ok",
        resetsAt: Date.parse("2026-12-25T12:00:00.000Z"),
      },
      {
        key: "weekly",
        label: "7d",
        usedPercent: 62,
        remainingPercent: 38,
        status: "ok",
        resetsAt: Date.parse("2026-12-28T00:00:00.000Z"),
      },
      {
        key: "monthly",
        label: "30d",
        usedPercent: 100,
        remainingPercent: 0,
        status: "rate-limited",
        resetsAt: Date.parse("2027-01-08T00:00:00.000Z"),
      },
    ]);
    expect(formatUsageCompact(snapshot!)).toBe("Go 5h 2% · 7d 38% · 30d 0%");
    expect(formatUsageDetail(snapshot!, Date.parse("2026-12-25T09:45:00.000Z"))).toEqual([
      "5h: 2% left · resets in 2h15m",
      "7d: 38% left · resets in 2d14h",
      "30d: 0% left · resets in 13d14h · rate limited",
    ]);
  });

  test("handles partial/string percentages and rejects malformed payloads", () => {
    const partial = parseOpenCodeGoUsage({
      usage: { rolling: { percent: "25", status: "ok" }, weekly: { nope: true } },
    });
    expect(partial?.windows).toHaveLength(1);
    expect(partial?.windows[0]).toMatchObject({ label: "5h", remainingPercent: 75 });
    expect(parseOpenCodeGoUsage({ usage: {} })).toBeUndefined();
    expect(parseOpenCodeGoUsage({ usage: { rolling: { percent: "bad" } } })).toBeUndefined();
    expect(parseOpenCodeGoUsage(null)).toBeUndefined();
  });

  test("formats countdowns and derives the usage URL", () => {
    expect(formatUsageCountdown(0)).toBe("now");
    expect(formatUsageCountdown(-10)).toBe("now");
    expect(formatUsageCountdown(45_000)).toBe("45s");
    expect(formatUsageCountdown(90_000)).toBe("1m");
    expect(formatUsageCountdown(3_661_000)).toBe("1h1m");
    expect(formatUsageCountdown(90_000_000)).toBe("1d1h");
    expect(openCodeGoUsageUrl()).toBe(OPENCODE_GO_USAGE_URL);
    expect(openCodeGoUsageUrl("http://127.0.0.1:4321/v1")).toBe(
      "http://127.0.0.1:4321/inference/go/v1/usage",
    );
    expect(openCodeGoUsageUrl("not a url")).toBe(OPENCODE_GO_USAGE_URL);
  });
});

describe("fetchOpenCodeGoUsage", () => {
  test("sends the bearer key and parses a successful response", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenUserAgent = "";
    const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seenUrl = String(input);
      const headers = init?.headers as Record<string, string>;
      seenAuth = headers.Authorization ?? "";
      seenUserAgent = headers["User-Agent"] ?? "";
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as unknown as typeof fetch;
    const snapshot = await fetchOpenCodeGoUsage({
      apiKey: "go-key",
      baseUrl: "http://mock.local/v1",
      fetchImpl: fakeFetch,
    });
    expect(seenUrl).toBe("http://mock.local/inference/go/v1/usage");
    expect(seenAuth).toBe("Bearer go-key");
    expect(seenUserAgent).toMatch(/^kern\//);
    expect(formatUsageCompact(snapshot)).toBe("Go 5h 2% · 7d 38% · 30d 0%");
  });

  test("fetchOpenCodeGoUsage aborts an in-flight request", async () => {
    const controller = new AbortController();
    const hangingFetch = ((_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    const pending = fetchOpenCodeGoUsage({
      apiKey: "k",
      fetchImpl: hangingFetch,
      signal: controller.signal,
      timeoutMs: 1000,
    });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toThrow("usage request aborted");
  });

  test("maps HTTP and payload errors clearly and sanitizes server messages", async () => {
    const respond = (status: number, body: string) =>
      (async () => new Response(body, { status })) as unknown as typeof fetch;
    await expect(
      fetchOpenCodeGoUsage({
        apiKey: "usage-key-123",
        fetchImpl: respond(401, JSON.stringify({ error: { message: "bad key\x1b[31m" } })),
      }),
    ).rejects.toThrow("OpenCode Go rejected the API key (401): bad key");
    const echoed = "go-secret-key-echo";
    try {
      await fetchOpenCodeGoUsage({
        apiKey: echoed,
        fetchImpl: respond(
          401,
          JSON.stringify({ error: { message: `Incorrect API key provided: ${echoed}` } }),
        ),
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(String(error)).toContain("[REDACTED]");
      expect(String(error)).not.toContain(echoed);
    }
    await expect(
      fetchOpenCodeGoUsage({
        apiKey: "k",
        fetchImpl: respond(403, JSON.stringify({ error: { message: "no plan" } })),
      }),
    ).rejects.toThrow("OpenCode Go subscription required (403): no plan");
    await expect(
      fetchOpenCodeGoUsage({ apiKey: "k", fetchImpl: respond(500, "oops") }),
    ).rejects.toThrow("OpenCode Go usage request failed (500)");
    await expect(
      fetchOpenCodeGoUsage({ apiKey: "k", fetchImpl: respond(200, "not json") }),
    ).rejects.toThrow("not valid JSON");
    await expect(
      fetchOpenCodeGoUsage({ apiKey: "k", fetchImpl: respond(200, JSON.stringify({ usage: {} })) }),
    ).rejects.toThrow("did not include usage windows");
  });

  test("times out and respects external aborts", async () => {
    const hangingFetch = ((_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    await expect(
      fetchOpenCodeGoUsage({ apiKey: "k", fetchImpl: hangingFetch, timeoutMs: 10 }),
    ).rejects.toThrow("usage request timed out after 10ms");

    const controller = new AbortController();
    controller.abort();
    await expect(
      fetchOpenCodeGoUsage({
        apiKey: "k",
        fetchImpl: hangingFetch,
        signal: controller.signal,
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("usage request aborted");
  });
});
