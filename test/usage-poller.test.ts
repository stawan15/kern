import { describe, expect, test } from "bun:test";
import { UsagePoller, type UsagePollerState } from "../src/terminal/usage-poller.ts";
import type { UsageSnapshot } from "../src/usage.ts";

function snapshot(percent: number): UsageSnapshot {
  return {
    fetchedAt: 1,
    limited: false,
    windows: [
      {
        key: "rolling",
        label: "5h",
        usedPercent: 100 - percent,
        remainingPercent: percent,
        status: "ok",
      },
    ],
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("UsagePoller", () => {
  test("fetches only for opencode-go, polls on interval and stops on dispose", async () => {
    let provider = "openai";
    const calls: string[] = [];
    const updates: UsagePollerState[] = [];
    const poller = new UsagePoller({
      fetch: async (requested) => {
        calls.push(requested);
        return snapshot(50);
      },
      getProvider: () => provider,
      intervalMs: 15,
      onUpdate: (state) => updates.push(state),
    });
    poller.start();
    await sleep(5);
    expect(calls).toEqual([]);
    expect(updates).toEqual([]);

    provider = "opencode-go";
    poller.sync();
    await sleep(5);
    expect(calls).toEqual(["opencode-go"]);
    expect(updates.at(-1)?.snapshot?.windows[0]?.remainingPercent).toBe(50);
    expect(updates.at(-1)?.error).toBeUndefined();

    await sleep(25);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    poller.dispose();
    const count = calls.length;
    await sleep(25);
    expect(calls.length).toBe(count);
  });

  test("aborts an in-flight request and clears state when leaving opencode-go", async () => {
    let provider = "opencode-go";
    let aborted = false;
    let calls = 0;
    const updates: UsagePollerState[] = [];
    const poller = new UsagePoller({
      fetch: (_requested, signal) =>
        new Promise<UsageSnapshot>((_resolve, reject) => {
          calls++;
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
      getProvider: () => provider,
      intervalMs: 1000,
      onUpdate: (state) => updates.push(state),
    });
    poller.start();
    await sleep(5);
    expect(calls).toBe(1);
    provider = "openai";
    poller.sync();
    expect(aborted).toBe(true);
    expect(poller.state).toEqual({});
    expect(updates.at(-1)).toEqual({});
    poller.dispose();
  });

  test("keeps the last snapshot and records an error when refresh fails", async () => {
    let fail = false;
    const poller = new UsagePoller({
      fetch: async () => {
        if (fail) throw new Error("refresh failed \x1b[31m");
        return snapshot(75);
      },
      getProvider: () => "opencode-go",
      intervalMs: 1000,
      onUpdate: () => {},
    });
    poller.start();
    await sleep(5);
    expect(poller.state.snapshot?.windows[0]?.remainingPercent).toBe(75);
    fail = true;
    await poller.refreshNow();
    expect(poller.state.snapshot?.windows[0]?.remainingPercent).toBe(75);
    expect(poller.state.error).toContain("refresh failed");
    expect(poller.state.error).not.toContain("\x1b");
    poller.dispose();
  });

  test("does not update after dispose", async () => {
    let resolveFetch: ((value: UsageSnapshot) => void) | undefined;
    const updates: UsagePollerState[] = [];
    const poller = new UsagePoller({
      fetch: () => new Promise<UsageSnapshot>((resolve) => {
        resolveFetch = resolve;
      }),
      getProvider: () => "opencode-go",
      intervalMs: 1000,
      onUpdate: (state) => updates.push(state),
    });
    poller.start();
    await sleep(5);
    poller.dispose();
    resolveFetch?.(snapshot(10));
    await sleep(5);
    expect(updates).toEqual([]);
  });

  test("sync on the same active provider re-emits current state without refetching", async () => {
    let calls = 0;
    const updates: UsagePollerState[] = [];
    const poller = new UsagePoller({
      fetch: async () => {
        calls++;
        return snapshot(70);
      },
      getProvider: () => "opencode-go",
      intervalMs: 1000,
      onUpdate: (state) => updates.push(state),
    });
    poller.start();
    await sleep(5);
    expect(calls).toBe(1);
    const before = updates.length;
    poller.sync();
    expect(calls).toBe(1);
    expect(updates.length).toBe(before + 1);
    expect(updates.at(-1)?.snapshot?.windows[0]?.remainingPercent).toBe(70);
    poller.dispose();
  });

  test("serializes overlapping refresh requests", async () => {
    const resolvers: Array<(value: UsageSnapshot) => void> = [];
    const poller = new UsagePoller({
      fetch: () =>
        new Promise<UsageSnapshot>((resolve) => {
          resolvers.push(resolve);
        }),
      getProvider: () => "opencode-go",
      intervalMs: 1000,
      onUpdate: () => {},
    });
    poller.start();
    await sleep(2);
    expect(resolvers).toHaveLength(1);
    const second = poller.refreshNow();
    const third = poller.refreshNow();
    expect(resolvers).toHaveLength(1);
    resolvers[0]?.(snapshot(40));
    await Promise.all([second, third]);
    await sleep(2);
    expect(poller.state.snapshot?.windows[0]?.remainingPercent).toBe(40);

    const fourth = poller.refreshNow();
    await sleep(2);
    expect(resolvers).toHaveLength(2);
    resolvers[1]?.(snapshot(60));
    await fourth;
    expect(poller.state.snapshot?.windows[0]?.remainingPercent).toBe(60);
    poller.dispose();
  });

  test("does not start fetches after dispose", async () => {
    let calls = 0;
    const poller = new UsagePoller({
      fetch: async () => {
        calls++;
        return snapshot(25);
      },
      getProvider: () => "opencode-go",
      intervalMs: 1000,
      onUpdate: () => {},
    });
    poller.start();
    await sleep(5);
    poller.dispose();
    const before = calls;
    await poller.refreshNow();
    poller.sync();
    poller.start();
    await sleep(5);
    expect(calls).toBe(before);
  });
});
