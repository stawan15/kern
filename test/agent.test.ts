import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Agent, type AgentEvent } from "../src/agent/loop.ts";
import { buildSystemPrompt, loadProjectInstructions } from "../src/agent/prompt.ts";
import { SessionStore, type SessionWriter } from "../src/session.ts";
import type { ToolContext, ToolResult } from "../src/tools/types.ts";
import type { ChatRequest, Message, Provider, StreamEvent, ToolMessage } from "../src/types.ts";

interface ScriptedTurn {
  events: StreamEvent[];
  error?: string;
}

class ScriptedProvider implements Provider {
  readonly id = "scripted";
  requests: ChatRequest[] = [];
  private turns: ScriptedTurn[];

  constructor(turns: ScriptedTurn[]) {
    this.turns = [...turns];
  }

  async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
    this.requests.push({ ...req, messages: [...req.messages] });
    const turn = this.turns.shift();
    if (!turn) throw new Error("no scripted turn left");
    if (turn.error) throw new Error(turn.error);
    for (const event of turn.events) yield event;
  }
}

async function collect(agent: Agent, text: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of agent.run(text)) events.push(event);
  return events;
}

let workspace: string;
beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "kern-agent-"));
});
afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe("agent loop", () => {
  test("streams text and returns a receipt when no tools are called", async () => {
    const provider = new ScriptedProvider([
      { events: [{ type: "text", text: "Hello" }, { type: "text", text: " world" }, { type: "usage", usage: { inputTokens: 5, outputTokens: 2 } }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "hi");

    expect(events).toEqual([
      { type: "text", text: "Hello" },
      { type: "text", text: " world" },
      {
        type: "turn_end",
        durationMs: expect.any(Number),
        tools: 0,
        usage: { inputTokens: 5, outputTokens: 2 },
        steps: 1,
        text: "Hello world",
      },
    ]);
    expect(agent.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(provider.requests[0]?.system).toContain("Workspace:");
    expect(provider.requests[0]?.system).toContain("auto: read, write, edit, bash, grep and glob");
    expect(provider.requests[0]?.tools.map((t) => t.name)).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      "grep",
      "glob",
    ]);
    expect(provider.requests[0]?.system).not.toContain("question tool");
    expect(provider.requests[0]?.system).toContain("Tool use:");
  });

  test("advertises question only through askUser and feeds answers back to the model", async () => {
    const askCalls: unknown[] = [];
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: {
              id: "q1",
              name: "question",
              arguments: JSON.stringify({
                questions: [
                  {
                    header: "Action",
                    question: "Continue?",
                    options: [{ label: "Yes", description: "Proceed" }],
                  },
                ],
              }),
            },
          },
        ],
      },
      { events: [{ type: "text", text: "continuing" }] },
      { events: [{ type: "text", text: "after removal" }] },
    ]);
    const agent = new Agent({
      provider,
      model: "m",
      cwd: workspace,
      mode: "auto",
      askUser: async (questions) => {
        askCalls.push(questions);
        return [["Yes"]];
      },
    });
    const events = await collect(agent, "ask first");
    expect(provider.requests[0]?.tools.map((t) => t.name)).toContain("question");
    expect(provider.requests[0]?.system).toContain("Use the question tool only when");
    expect(askCalls).toEqual([
      [
        {
          header: "Action",
          question: "Continue?",
          options: [{ label: "Yes", description: "Proceed" }],
        },
      ],
    ]);
    const toolEvents = events.filter((e) => e.type === "tool");
    expect(toolEvents[0]).toMatchObject({
      type: "tool",
      display: { name: "question", detail: "1/1 answered", ok: true },
    });
    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "q1",
      content: expect.stringContaining('User has answered your questions: "Continue?"="Yes"'),
    });
    expect(events.at(-1)).toMatchObject({ type: "turn_end", text: "continuing" });

    // Removing the callback updates both the prompt and advertised tools.
    agent.setAskUser(undefined);
    const after = await collect(agent, "again");
    expect(after.at(-1)).toMatchObject({ type: "turn_end", text: "after removal" });
    const request = provider.requests.at(-1);
    expect(request?.tools.map((t) => t.name)).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      "grep",
      "glob",
    ]);
    expect(request?.system).not.toContain("question tool");
    expect(request?.system).not.toContain("plus question");
    expect(agent.estimateContextTokens()).toBeGreaterThan(0);
  });

  test("question tool is hidden without askUser and reports unavailability if called", async () => {
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: {
              id: "q1",
              name: "question",
              arguments: JSON.stringify({
                questions: [
                  { header: "Action", question: "Continue?", options: [] },
                ],
              }),
            },
          },
        ],
      },
      { events: [{ type: "text", text: "ok" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "hi");
    expect(provider.requests[0]?.tools.map((t) => t.name)).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      "grep",
      "glob",
    ]);
    const toolEvent = events.find((e) => e.type === "tool");
    expect(toolEvent?.type === "tool" ? toolEvent.display.ok : true).toBe(false);
    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      content: expect.stringContaining("not available"),
    });
  });

  test("runs a read -> edit -> bash tool loop", async () => {
    await fs.writeFile(path.join(workspace, "a.txt"), "old\n");
    const provider = new ScriptedProvider([
      {
        events: [
          { type: "tool_call", call: { id: "c1", name: "read", arguments: '{"path":"a.txt"}' } },
        ],
      },
      {
        events: [
          { type: "tool_call", call: { id: "c2", name: "edit", arguments: '{"path":"a.txt","old_string":"old","new_string":"new"}' } },
        ],
      },
      {
        events: [
          { type: "tool_call", call: { id: "c3", name: "bash", arguments: JSON.stringify({ command: `bun -e "console.log((await Bun.file('a.txt').text()).trim())"` }) } },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "edit the file");

    const toolEvents = events.filter((e) => e.type === "tool");
    expect(toolEvents).toHaveLength(3);
    expect(toolEvents.map((e) => (e.type === "tool" ? e.display.name : ""))).toEqual(["read", "edit", "bash"]);
    const editEvent = toolEvents[1];
    expect(editEvent?.type === "tool" ? editEvent.diff?.path : undefined).toBe("a.txt");
    expect(editEvent?.type === "tool" ? editEvent.diff?.rows.some((row) => row.right?.kind === "add" && row.right.text === "new") : false).toBe(true);
    const end = events.at(-1);
    expect(end?.type === "turn_end" ? end.tools : 0).toBe(3);
    expect(events.some((e) => e.type === "text" && e.text === "done")).toBe(true);

    // The second request must include the previous assistant tool call + tool result.
    expect(provider.requests[1]?.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(provider.requests[3]?.messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "c3",
      content: expect.stringContaining("new"),
    });
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("new\n");
  });

  test("reports tool failures to the model and continues", async () => {
    const provider = new ScriptedProvider([
      { events: [{ type: "tool_call", call: { id: "c1", name: "read", arguments: '{"path":"missing.txt"}' } }] },
      { events: [{ type: "text", text: "sorry" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "read missing");
    const toolEvent = events.find((e) => e.type === "tool");
    expect(toolEvent?.type === "tool" ? toolEvent.display.ok : true).toBe(false);
    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "c1",
      content: expect.stringContaining("ENOENT"),
    });
  });

  test("plan mode refuses mutating tools and reports them as failed", async () => {
    const provider = new ScriptedProvider([
      { events: [{ type: "tool_call", call: { id: "c1", name: "bash", arguments: '{"command":"echo hi > x"}' } }] },
      { events: [{ type: "text", text: "planned" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "plan" });
    const events = await collect(agent, "plan");
    const toolEvent = events.find((e) => e.type === "tool");
    expect(toolEvent?.type === "tool" ? toolEvent.display.ok : true).toBe(false);
    expect(provider.requests[0]?.system).toContain("plan: read-only");
    await expect(fs.stat(path.join(workspace, "x"))).rejects.toThrow();
  });

  test("handles malformed tool arguments as a tool error", async () => {
    const provider = new ScriptedProvider([
      { events: [{ type: "tool_call", call: { id: "c1", name: "read", arguments: "{nope" } }] },
      { events: [{ type: "text", text: "retry" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "go");
    const toolEvent = events.find((e) => e.type === "tool");
    expect(toolEvent?.type === "tool" ? toolEvent.display.ok : true).toBe(false);
    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({ content: expect.stringContaining("JSON") });
  });

  test("yields an error event when the provider fails and does not persist partial assistant text", async () => {
    const provider = new ScriptedProvider([{ events: [], error: "boom" }]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "hi");
    expect(events).toEqual([{ type: "error", message: "boom" }]);
    expect(agent.messages.map((m) => m.role)).toEqual(["user"]);
  });

  test("compacts older messages via the provider and persists a compact snapshot", async () => {
    const store = new SessionStore(workspace);
    const writer = await store.create({ cwd: workspace, provider: "openai", model: "m" });
    const provider = new ScriptedProvider([
      { events: [{ type: "text", text: "Earlier: user edited a.txt." }] },
    ]);
    const agent = new Agent({
      provider,
      model: "m",
      cwd: workspace,
      mode: "auto",
      session: writer,
    });
    agent.loadMessages([
      { role: "user", content: "first request ".repeat(50) },
      { role: "assistant", content: "first answer ".repeat(50) },
      { role: "user", content: "recent request" },
      { role: "assistant", content: "recent answer" },
    ]);
    const before = agent.estimateContextTokens();
    const result = await agent.compact();
    expect(result).toMatchObject({ summarized: 2, kept: 2 });
    expect(result.after).toBeLessThan(before);
    expect(agent.messages).toHaveLength(2);
    const firstMessage = agent.messages[0];
    expect(firstMessage?.role).toBe("user");
    const firstContent = firstMessage?.role === "user" ? firstMessage.content : "";
    expect(firstContent).toContain("Summary of earlier conversation");
    expect(firstContent).toContain("recent request");
    expect(agent.messages[1]).toEqual({ role: "assistant", content: "recent answer" });
    expect(provider.requests.at(-1)?.tools).toEqual([]);
    const summaryRequest = provider.requests.at(-1)?.messages[0];
    expect(summaryRequest?.role === "user" ? summaryRequest.content : "").toContain("first request");
    const loaded = await store.load(writer.id);
    expect(loaded?.messages).toEqual(agent.messages);
    const raw = await fs.readFile(writer.file, "utf8");
    expect(raw).toContain('"type":"compact"');
  });

  test("compaction keeps newest history within the 60k transcript cap and forwards onRetry", async () => {
    const provider = new ScriptedProvider([{ events: [{ type: "text", text: "summary" }] }]);
    const retry = () => {};
    const agent = new Agent({
      provider,
      model: "m",
      cwd: workspace,
      mode: "auto",
      onRetry: retry,
    });
    const oldMessages: Message[] = [];
    for (let index = 0; index < 20; index++) {
      oldMessages.push({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `FILLER_${index} ` + "x".repeat(3900),
      });
    }
    oldMessages.push(
      { role: "user", content: "NEWEST_OLD_TOKEN" },
      { role: "assistant", content: "old answer" },
    );
    agent.loadMessages([...oldMessages, { role: "user", content: "latest question" }]);
    expect(agent.canCompact()).toBe(true);
    const result = await agent.compact();
    expect(result).toMatchObject({ summarized: 22, kept: 1 });
    const request = provider.requests.at(-1);
    expect(request?.onRetry).toBe(retry);
    const content = request?.messages[0]?.role === "user" ? request.messages[0].content : "";
    const transcript = content.slice(content.indexOf("\n\n") + 2);
    expect(transcript.length).toBeLessThanOrEqual(60_000);
    expect(transcript.startsWith("[earlier transcript truncated]")).toBe(true);
    expect(transcript).toContain("NEWEST_OLD_TOKEN");
    expect(transcript).not.toContain("FILLER_0 ");
    expect(transcript).not.toContain("FILLER_4 ");
    expect(transcript).toContain("FILLER_5 ");
  });

  test("compaction normalizes mid-stream abort errors and leaves state unchanged", async () => {
    const provider: Provider = {
      id: "abortable",
      async *stream(req) {
        yield { type: "text", text: "partial" };
        await new Promise<void>((_resolve, reject) => {
          const onAbort = () => reject(new Error("raw stream abort"));
          if (req.signal?.aborted) onAbort();
          else req.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const snapshot = [
      { role: "user" as const, content: "old one" },
      { role: "assistant" as const, content: "old answer" },
      { role: "user" as const, content: "new one" },
    ];
    agent.loadMessages(snapshot);
    const controller = new AbortController();
    const pending = agent.compact(controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(pending).rejects.toThrow("compact aborted");
    expect(agent.messages).toEqual(snapshot);
  });

  test("compact rejects short conversations and leaves messages intact on errors", async () => {
    const shortProvider = new ScriptedProvider([]);
    const shortAgent = new Agent({ provider: shortProvider, model: "m", cwd: workspace, mode: "auto" });
    await expect(shortAgent.compact()).rejects.toThrow("not enough conversation");

    const provider = new ScriptedProvider([{ events: [], error: "summary failed" }]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    agent.loadMessages([
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
      { role: "assistant", content: "four" },
    ]);
    const snapshot = [...agent.messages];
    await expect(agent.compact()).rejects.toThrow("summary failed");
    expect(agent.messages).toEqual(snapshot);
    const abort = new AbortController();
    abort.abort();
    await expect(agent.compact(abort.signal)).rejects.toThrow("compact aborted");
  });

  test("undo restores originals, deletes created files and reverts change tracking", async () => {
    await fs.writeFile(path.join(workspace, "a.txt"), "old\n");
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: {
              id: "c1",
              name: "edit",
              arguments: JSON.stringify({ path: "a.txt", old_string: "old", new_string: "new" }),
            },
          },
        ],
      },
      {
        events: [
          {
            type: "tool_call",
            call: {
              id: "c2",
              name: "write",
              arguments: JSON.stringify({ path: "b.txt", content: "created\n" }),
            },
          },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "change files");
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("new\n");
    expect(await fs.readFile(path.join(workspace, "b.txt"), "utf8")).toBe("created\n");
    expect(agent.getUndoCount()).toBe(2);
    expect(agent.getChanges()).toEqual([
      { path: "a.txt", added: 1, removed: 1, tool: "edit" },
      { path: "b.txt", added: 1, removed: 0, tool: "write" },
    ]);

    expect(await agent.undo(1)).toEqual({ restored: ["b.txt"], remaining: 1 });
    await expect(fs.stat(path.join(workspace, "b.txt"))).rejects.toThrow();
    expect(agent.getChanges()).toEqual([{ path: "a.txt", added: 1, removed: 1, tool: "edit" }]);
    expect(await agent.undo(1)).toEqual({ restored: ["a.txt"], remaining: 0 });
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("old\n");
    expect(agent.getChanges()).toEqual([]);
    await expect(agent.undo()).rejects.toThrow("nothing to undo");
    await expect(agent.undo(0)).rejects.toThrow("positive integer");
  });

  test("undo restores an overwritten existing file and is cleared by clear/load", async () => {
    await fs.writeFile(path.join(workspace, "a.txt"), "original\n");
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: {
              id: "c1",
              name: "write",
              arguments: JSON.stringify({ path: "a.txt", content: "replaced\n" }),
            },
          },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "overwrite");
    expect(agent.getUndoCount()).toBe(1);
    await agent.undo();
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("original\n");
    await fs.writeFile(path.join(workspace, "a.txt"), "again\n");
    agent.clear();
    expect(agent.getUndoCount()).toBe(0);
  });

  test("undo restores exact binary bytes and file modes", async () => {
    const original = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x41, 0xc3, 0x28, 0x0a]);
    const file = path.join(workspace, "data.bin");
    await fs.writeFile(file, original);
    if (process.platform !== "win32") await fs.chmod(file, 0o640);
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: { id: "c1", name: "write", arguments: JSON.stringify({ path: "data.bin", content: "text\n" }) },
          },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "overwrite binary");
    expect((await fs.readFile(file)).equals(original)).toBe(false);
    await agent.undo();
    expect((await fs.readFile(file)).equals(original)).toBe(true);
    if (process.platform !== "win32") {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o640);
    }
  });

  test("undo is rejected in plan mode and allowed again in auto", async () => {
    const file = path.join(workspace, "a.txt");
    await fs.writeFile(file, "old\n");
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: { id: "c1", name: "write", arguments: JSON.stringify({ path: "a.txt", content: "new\n" }) },
          },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "edit");
    agent.setMode("plan");
    await expect(agent.undo()).rejects.toThrow("not available in plan mode");
    expect(await fs.readFile(file, "utf8")).toBe("new\n");
    agent.setMode("auto");
    await agent.undo();
    expect(await fs.readFile(file, "utf8")).toBe("old\n");
  });

  test("undo guards concurrency and cancels cleanly if the session clears", async () => {
    await fs.writeFile(path.join(workspace, "a.txt"), "a0\n");
    await fs.writeFile(path.join(workspace, "b.txt"), "b0\n");
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: { id: "c1", name: "write", arguments: JSON.stringify({ path: "a.txt", content: "a1\n" }) },
          },
          {
            type: "tool_call",
            call: { id: "c2", name: "write", arguments: JSON.stringify({ path: "b.txt", content: "b1\n" }) },
          },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "edit both");
    expect(agent.getUndoCount()).toBe(2);
    const first = agent.undo(1);
    await expect(agent.undo(1)).rejects.toThrow("already in progress");
    expect(await first).toEqual({ restored: ["b.txt"], remaining: 1 });
    expect(await fs.readFile(path.join(workspace, "b.txt"), "utf8")).toBe("b0\n");
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("a1\n");

    const pending = agent.undo(1);
    agent.clear();
    await expect(pending).rejects.toThrow("undo cancelled");
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("a1\n");
    expect(agent.getUndoCount()).toBe(0);
  });

  test("undo prevalidates sensitive later entries before restoring anything", async () => {
    await fs.writeFile(path.join(workspace, "a.txt"), "a0\n");
    await fs.writeFile(path.join(workspace, ".env"), "S=0\n");
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: { id: "c1", name: "write", arguments: JSON.stringify({ path: "a.txt", content: "a1\n" }) },
          },
          {
            type: "tool_call",
            call: { id: "c2", name: "write", arguments: JSON.stringify({ path: ".env", content: "S=1\n" }) },
          },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({
      provider,
      model: "m",
      cwd: workspace,
      mode: "auto",
      allowSensitive: true,
    });
    await collect(agent, "edit both");
    expect(agent.getUndoCount()).toBe(2);
    agent.setAllowSensitive(false);
    await expect(agent.undo(2)).rejects.toThrow("sensitive path");
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("a1\n");
    expect(await fs.readFile(path.join(workspace, ".env"), "utf8")).toBe("S=1\n");
    expect(agent.getUndoCount()).toBe(2);
    agent.setAllowSensitive(true);
    await expect(agent.undo(2)).resolves.toEqual({ restored: [".env", "a.txt"], remaining: 0 });
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("a0\n");
    expect(await fs.readFile(path.join(workspace, ".env"), "utf8")).toBe("S=0\n");
  });

  test("undo can be aborted during prevalidation without changing files", async () => {
    const file = path.join(workspace, "a.txt");
    await fs.writeFile(file, "old\n");
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: { id: "c1", name: "write", arguments: JSON.stringify({ path: "a.txt", content: "new\n" }) },
          },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "edit");
    const controller = new AbortController();
    const pending = agent.undo(1, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("undo cancelled");
    expect(await fs.readFile(file, "utf8")).toBe("new\n");
    expect(agent.getUndoCount()).toBe(1);
    await agent.undo();
    expect(await fs.readFile(file, "utf8")).toBe("old\n");
    const aborted = new AbortController();
    aborted.abort();
    await expect(agent.undo(1, aborted.signal)).rejects.toThrow("undo cancelled");
  });

  test("undo keeps only the newest 50 checkpoints", async () => {
    const calls = Array.from({ length: 55 }, (_, index) => ({
      type: "tool_call" as const,
      call: {
        id: `c${index}`,
        name: "write",
        arguments: JSON.stringify({ path: `f${index}.txt`, content: `v${index}\n` }),
      },
    }));
    const provider = new ScriptedProvider([
      { events: calls },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "write many");
    expect(agent.getUndoCount()).toBe(50);
    const result = await agent.undo(50);
    expect(result).toEqual({
      restored: Array.from({ length: 50 }, (_, index) => `f${54 - index}.txt`),
      remaining: 0,
    });
    for (let index = 0; index < 5; index++) {
      await expect(fs.stat(path.join(workspace, `f${index}.txt`))).resolves.toBeTruthy();
    }
    for (let index = 5; index < 55; index++) {
      await expect(fs.stat(path.join(workspace, `f${index}.txt`))).rejects.toThrow();
    }
  });

  test("undo skips snapshots for files larger than 2 MB", async () => {
    const file = path.join(workspace, "big.bin");
    await fs.writeFile(file, Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: { id: "c1", name: "write", arguments: JSON.stringify({ path: "big.bin", content: "small\n" }) },
          },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "overwrite big");
    expect(agent.getUndoCount()).toBe(0);
    expect(await fs.readFile(file, "utf8")).toBe("small\n");
    await expect(agent.undo()).rejects.toThrow("nothing to undo");
  });

  test("sensitive and plan-mode edits do not create checkpoints", async () => {
    await fs.writeFile(path.join(workspace, ".env"), "SECRET=one\n");
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: {
              id: "c1",
              name: "write",
              arguments: JSON.stringify({ path: ".env", content: "SECRET=two\n" }),
            },
          },
        ],
      },
      { events: [{ type: "text", text: "blocked" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "try");
    expect(agent.getUndoCount()).toBe(0);
    expect(await fs.readFile(path.join(workspace, ".env"), "utf8")).toBe("SECRET=one\n");
  });

  test("runs multiple read-only tool calls concurrently but keeps call order", async () => {
    await fs.writeFile(path.join(workspace, "a.txt"), "alpha\nbeta\n");
    await fs.writeFile(path.join(workspace, "b.txt"), "beta\ngamma\n");
    const provider = new ScriptedProvider([
      {
        events: [
          { type: "tool_call", call: { id: "r1", name: "read", arguments: '{"path":"a.txt"}' } },
          { type: "tool_call", call: { id: "r2", name: "grep", arguments: '{"pattern":"beta"}' } },
          { type: "tool_call", call: { id: "r3", name: "glob", arguments: '{"pattern":"*.txt"}' } },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "inspect");
    expect(events.slice(0, 6).map((event) => event.type)).toEqual([
      "tool_start",
      "tool_start",
      "tool_start",
      "tool",
      "tool",
      "tool",
    ]);
    expect(
      events.filter((event) => event.type === "tool_start").map((event) => event.name),
    ).toEqual(["read", "grep", "glob"]);
    const toolMessages = agent.messages.filter(
      (message): message is ToolMessage => message.role === "tool",
    );
    expect(toolMessages.map((message) => message.toolCallId)).toEqual(["r1", "r2", "r3"]);
    expect(toolMessages.map((message) => message.toolName)).toEqual(["read", "grep", "glob"]);
    expect(toolMessages[0]?.content).toContain("1| alpha");
    expect(toolMessages[1]?.content).toContain("a.txt:2: beta");
    expect(toolMessages[1]?.content).toContain("b.txt:1: beta");
    expect(toolMessages[2]?.content).toContain("a.txt");
    expect(toolMessages[2]?.content).toContain("b.txt");
  });

  test("overlaps read-only batch execution and preserves completion order", async () => {
    const started: string[] = [];
    const pending = new Map<string, (result: ToolResult) => void>();
    const toolRunner = (_name: string, args: Record<string, unknown>) => {
      const key = String(args.path);
      started.push(key);
      return new Promise<ToolResult>((resolve) => pending.set(key, resolve));
    };
    const provider = new ScriptedProvider([
      {
        events: [
          { type: "tool_call", call: { id: "r1", name: "read", arguments: '{"path":"a.txt"}' } },
          { type: "tool_call", call: { id: "r2", name: "read", arguments: '{"path":"b.txt"}' } },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto", toolRunner });
    const iterator = agent.run("inspect");
    const events: AgentEvent[] = [];
    const first = await iterator.next();
    expect(first.done).toBe(false);
    events.push(first.value as AgentEvent);
    await Promise.resolve();
    // Both executions started before either promise resolves.
    expect(started).toEqual(["a.txt", "b.txt"]);
    pending.get("b.txt")!({ content: "B" });
    pending.get("a.txt")!({ content: "A" });
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      events.push(next.value);
    }
    expect(events.map((event) => event.type)).toEqual([
      "tool_start",
      "tool_start",
      "tool",
      "tool",
      "text",
      "turn_end",
    ]);
    const toolMessages = agent.messages.filter(
      (message): message is ToolMessage => message.role === "tool",
    );
    expect(toolMessages.map((message) => message.content)).toEqual(["A", "B"]);
    expect(toolMessages.map((message) => message.toolCallId)).toEqual(["r1", "r2"]);
  });

  test("aborts before launching a read-only batch interrupted during assistant persist", async () => {
    const controller = new AbortController();
    let runnerCalls = 0;
    const session = {
      append: async (message: Message) => {
        if (message.role === "assistant") controller.abort();
      },
    } as unknown as SessionWriter;
    const provider = new ScriptedProvider([
      {
        events: [
          { type: "tool_call", call: { id: "r1", name: "read", arguments: '{"path":"a.txt"}' } },
          { type: "tool_call", call: { id: "r2", name: "read", arguments: '{"path":"b.txt"}' } },
        ],
      },
    ]);
    const agent = new Agent({
      provider,
      model: "m",
      cwd: workspace,
      mode: "auto",
      session,
      toolRunner: async () => {
        runnerCalls++;
        return { content: "should not run" };
      },
    });
    const events: AgentEvent[] = [];
    for await (const event of agent.run("read", controller.signal)) events.push(event);
    expect(runnerCalls).toBe(0);
    expect(events).toEqual([{ type: "error", message: "interrupted" }]);
    const toolMessages = agent.messages.filter(
      (message): message is ToolMessage => message.role === "tool",
    );
    expect(toolMessages.map((message) => message.toolCallId)).toEqual(["r1", "r2"]);
    expect(toolMessages.map((message) => message.content)).toEqual([
      "Interrupted before execution.",
      "Interrupted before execution.",
    ]);
    expect(toolMessages.every((message) => message.isError)).toBe(true);
  });

  test("reports interrupted after an in-flight read-only batch abort", async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const toolRunner = (
      _name: string,
      args: Record<string, unknown>,
      ctx: ToolContext,
    ) =>
      new Promise<ToolResult>((resolve) => {
        const path = String(args.path);
        started.push(path);
        const finish = () => resolve({ content: `aborted ${path}`, isError: true });
        if (ctx.signal?.aborted) finish();
        else ctx.signal?.addEventListener("abort", finish, { once: true });
      });
    const provider = new ScriptedProvider([
      {
        events: [
          { type: "tool_call", call: { id: "r1", name: "read", arguments: '{"path":"a.txt"}' } },
          { type: "tool_call", call: { id: "r2", name: "read", arguments: '{"path":"b.txt"}' } },
        ],
      },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto", toolRunner });
    const events: AgentEvent[] = [];
    for await (const event of agent.run("inspect", controller.signal)) {
      events.push(event);
      if (event.type === "tool_start" && !controller.signal.aborted) {
        await Promise.resolve();
        controller.abort();
      }
    }
    expect(started).toEqual(["a.txt", "b.txt"]);
    expect(events.at(-1)).toEqual({ type: "error", message: "interrupted" });
    expect(events.filter((event) => event.type === "tool")).toHaveLength(2);
    expect(provider.requests).toHaveLength(1);
    const toolMessages = agent.messages.filter(
      (message): message is ToolMessage => message.role === "tool",
    );
    expect(toolMessages.map((message) => message.content)).toEqual([
      "aborted a.txt",
      "aborted b.txt",
    ]);
  });

  test("keeps mixed read-only and write calls sequential in call order", async () => {
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: {
              id: "c1",
              name: "write",
              arguments: JSON.stringify({ path: "mixed.txt", content: "written\n" }),
            },
          },
          { type: "tool_call", call: { id: "c2", name: "read", arguments: '{"path":"mixed.txt"}' } },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "write then read");
    expect(events.map((event) => event.type)).toEqual([
      "tool_start",
      "tool",
      "tool_start",
      "tool",
      "text",
      "turn_end",
    ]);
    const toolMessages = agent.messages.filter(
      (message): message is ToolMessage => message.role === "tool",
    );
    expect(toolMessages.map((message) => message.toolCallId)).toEqual(["c1", "c2"]);
    expect(toolMessages[0]?.content).toContain("Wrote mixed.txt");
    expect(toolMessages[1]?.content).toBe("1| written");
  });

  test("a failing read in a parallel batch does not cancel sibling reads", async () => {
    await fs.writeFile(path.join(workspace, "a.txt"), "ok\n");
    const provider = new ScriptedProvider([
      {
        events: [
          { type: "tool_call", call: { id: "r1", name: "read", arguments: '{"path":"missing.txt"}' } },
          { type: "tool_call", call: { id: "r2", name: "read", arguments: '{"path":"a.txt"}' } },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "inspect");
    expect(events.map((event) => event.type)).toEqual([
      "tool_start",
      "tool_start",
      "tool",
      "tool",
      "text",
      "turn_end",
    ]);
    const toolMessages = agent.messages.filter(
      (message): message is ToolMessage => message.role === "tool",
    );
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0]?.toolCallId).toBe("r1");
    expect(toolMessages[0]?.isError).toBe(true);
    expect(toolMessages[1]?.toolCallId).toBe("r2");
    expect(toolMessages[1]?.content).toBe("1| ok");
  });

  test("caps parallel read-only tool concurrency at four", async () => {
    let active = 0;
    let peak = 0;
    const toolRunner = async (_name: string, args: Record<string, unknown>) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return { content: String(args.path) };
    };
    const provider = new ScriptedProvider([
      {
        events: Array.from({ length: 6 }, (_, index) => ({
          type: "tool_call" as const,
          call: { id: `r${index}`, name: "read", arguments: JSON.stringify({ path: `p${index}` }) },
        })),
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto", toolRunner });
    const events = await collect(agent, "inspect");
    expect(peak).toBeLessThanOrEqual(4);
    expect(events.filter((event) => event.type === "tool")).toHaveLength(6);
    const toolMessages = agent.messages.filter(
      (message): message is ToolMessage => message.role === "tool",
    );
    expect(toolMessages.map((message) => message.content)).toEqual([
      "p0",
      "p1",
      "p2",
      "p3",
      "p4",
      "p5",
    ]);
  });

  test("falls back to sequential execution when a read-only batch has invalid JSON", async () => {
    await fs.writeFile(path.join(workspace, "a.txt"), "alpha\n");
    const provider = new ScriptedProvider([
      {
        events: [
          { type: "tool_call", call: { id: "r1", name: "read", arguments: '{"path":"a.txt"}' } },
          { type: "tool_call", call: { id: "r2", name: "read", arguments: "{nope" } },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "inspect");
    expect(events.map((event) => event.type)).toEqual([
      "tool_start",
      "tool",
      "tool",
      "text",
      "turn_end",
    ]);
    const toolMessages = agent.messages.filter(
      (message): message is ToolMessage => message.role === "tool",
    );
    expect(toolMessages.map((message) => message.toolCallId)).toEqual(["r1", "r2"]);
    expect(toolMessages[0]?.content).toContain("1| alpha");
    expect(toolMessages[1]?.isError).toBe(true);
  });

  test("stops after maxSteps without a final answer", async () => {
    const turns: ScriptedTurn[] = Array.from({ length: 3 }, (_, i) => ({
      events: [
        { type: "tool_call", call: { id: `c${i}`, name: "read", arguments: '{"path":"none.txt"}' } },
      ],
    }));
    const provider = new ScriptedProvider(turns);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto", maxSteps: 2 });
    const events = await collect(agent, "loop");
    expect(events.at(-1)).toEqual({ type: "error", message: "stopped after 2 steps without a final answer" });
  });

  test("clear resets messages and tracked changes", async () => {
    const provider = new ScriptedProvider([
      { events: [{ type: "tool_call", call: { id: "c1", name: "write", arguments: '{"path":"a.txt","content":"hi\\n"}' } }] },
      { events: [{ type: "text", text: "ok" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "hi");
    expect(events.some((e) => e.type === "tool_start" && e.name === "write")).toBe(true);
    expect(agent.getChanges()).toEqual([{ path: "a.txt", added: 1, removed: 0, tool: "write" }]);
    agent.clear();
    expect(agent.messages).toEqual([]);
    expect(agent.getChanges()).toEqual([]);
  });

  test("tracks write/edit changes with counts and ignores failures", async () => {
    await fs.writeFile(path.join(workspace, "a.txt"), "old\n");
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: { id: "c1", name: "write", arguments: JSON.stringify({ path: "new.txt", content: "one\ntwo\n" }) },
          },
        ],
      },
      {
        events: [
          {
            type: "tool_call",
            call: {
              id: "c2",
              name: "edit",
              arguments: JSON.stringify({ path: "a.txt", old_string: "old", new_string: "new" }),
            },
          },
        ],
      },
      {
        events: [
          {
            type: "tool_call",
            call: { id: "c3", name: "edit", arguments: JSON.stringify({ path: "a.txt", old_string: "nope", new_string: "x" }) },
          },
        ],
      },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "change files");
    expect(agent.getChanges()).toEqual([
      { path: "a.txt", added: 1, removed: 1, tool: "edit" },
      { path: "new.txt", added: 2, removed: 0, tool: "write" },
    ]);
  });

  test("setMode updates prompt and tool permissions between auto and plan", async () => {
    const provider = new ScriptedProvider([
      { events: [{ type: "text", text: "planned" }] },
      { events: [{ type: "tool_call", call: { id: "c1", name: "write", arguments: '{"path":"a.txt","content":"x"}' } }] },
      { events: [{ type: "text", text: "written" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "plan" });
    await collect(agent, "first");
    expect(provider.requests[0]?.system).toContain("plan: read-only");
    agent.setMode("auto");
    expect(agent.getMode()).toBe("auto");
    const events = await collect(agent, "write");
    expect(provider.requests[1]?.system).toContain("auto: read, write, edit, bash, grep and glob");
    expect(events.some((e) => e.type === "tool" && e.display.ok)).toBe(true);
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("x");
  });

  test("forwards setModel, setEffort, setOnRetry and bashSandbox settings to requests/tools", async () => {
    const retries: Array<{ attempt: number; maxRetries: number; delayMs: number; reason: string; status?: number }> = [];
    let seenModel = "";
    let seenEffort: string | undefined;
    let seenOnRetry = false;
    const provider: Provider = {
      id: "inspect",
      async *stream(request) {
        seenModel = request.model;
        seenEffort = request.effort;
        seenOnRetry = typeof request.onRetry === "function";
        request.onRetry?.({ attempt: 1, maxRetries: 2, delayMs: 5, reason: "HTTP 429", status: 429 });
        yield { type: "text", text: "ok" };
      },
    };
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    agent.setModel("m2");
    agent.setEffort("high");
    agent.setOnRetry((info) => retries.push(info));
    agent.setBashSandbox(true);
    expect(agent.getModel()).toBe("m2");
    expect(agent.getEffort()).toBe("high");
    expect(agent.getBashSandbox()).toBe(true);
    const events = await collect(agent, "hi");
    expect(seenModel).toBe("m2");
    expect(seenEffort).toBe("high");
    expect(seenOnRetry).toBe(true);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.status).toBe(429);
    expect(events.at(-1)).toMatchObject({ type: "turn_end", text: "ok" });
    agent.setEffort(undefined);
    expect(agent.getEffort()).toBeUndefined();
  });

  test("setProvider switches the provider used for later turns", async () => {
    const seen: string[] = [];
    const first: Provider = {
      id: "first",
      async *stream() {
        seen.push("first");
        yield { type: "text", text: "one" };
      },
    };
    const second: Provider = {
      id: "second",
      async *stream() {
        seen.push("second");
        yield { type: "text", text: "two" };
      },
    };
    const agent = new Agent({ provider: first, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "a");
    agent.setProvider(second);
    const events = await collect(agent, "b");
    expect(seen).toEqual(["first", "second"]);
    expect(events.at(-1)).toMatchObject({ type: "turn_end", text: "two" });
  });

  test("sensitive credential paths are blocked by default and allowed after setAllowSensitive", async () => {
    await fs.writeFile(path.join(workspace, ".env"), "SECRET=1\n");
    const provider = new ScriptedProvider([
      { events: [{ type: "tool_call", call: { id: "c1", name: "read", arguments: '{"path":".env"}' } }] },
      { events: [{ type: "tool_call", call: { id: "c2", name: "read", arguments: '{"path":".env"}' } }] },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "read .env");
    const toolEvents = events.filter((e) => e.type === "tool");
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents[0]?.type === "tool" ? toolEvents[0].display.ok : true).toBe(false);
    expect(toolEvents[0]?.type === "tool" ? toolEvents[0].display.detail : "").toContain("sensitive");
    // second turn still blocked until explicitly allowed
    const provider2 = new ScriptedProvider([
      { events: [{ type: "tool_call", call: { id: "c3", name: "read", arguments: '{"path":".env"}' } }] },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const allowed = new Agent({ provider: provider2, model: "m", cwd: workspace, mode: "auto", allowSensitive: true });
    const allowedEvents = await collect(allowed, "read .env");
    expect(allowedEvents.find((e) => e.type === "tool" && e.display.ok)).toBeDefined();
    agent.setAllowSensitive(true);
    const provider3 = new ScriptedProvider([
      { events: [{ type: "tool_call", call: { id: "c4", name: "read", arguments: '{"path":".env"}' } }] },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const flipped = new Agent({ provider: provider3, model: "m", cwd: workspace, mode: "auto" });
    flipped.setAllowSensitive(true);
    const flippedEvents = await collect(flipped, "read .env");
    expect(flippedEvents.find((e) => e.type === "tool" && e.display.ok)).toBeDefined();
  });

  test("reports an empty provider stream as an error", async () => {
    const provider = new ScriptedProvider([{ events: [] }]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const events = await collect(agent, "hi");
    expect(events).toEqual([{ type: "error", message: "provider returned no content" }]);
    expect(agent.messages.map((m) => m.role)).toEqual(["user"]);
  });

  test("aborting during a tool stops remaining tool calls and prevents writes", async () => {
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "tool_call",
            call: {
              id: "c1",
              name: "bash",
              arguments: JSON.stringify({ command: `bun -e "setTimeout(function(){}, 5000)"` }),
            },
          },
          {
            type: "tool_call",
            call: {
              id: "c2",
              name: "write",
              arguments: JSON.stringify({ path: "should-not-exist.txt", content: "x" }),
            },
          },
        ],
      },
    ]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const events: AgentEvent[] = [];
    for await (const event of agent.run("go", controller.signal)) events.push(event);
    expect(events.at(-1)).toEqual({ type: "error", message: "interrupted" });
    await expect(fs.stat(path.join(workspace, "should-not-exist.txt"))).rejects.toThrow();
    expect(provider.requests).toHaveLength(1);
    expect(agent.messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "c2",
      content: "Interrupted before execution.",
      isError: true,
    });
  }, 15_000);
});

describe("prompt", () => {
  test("loads AGENTS.md and truncates oversized files", async () => {
    expect(await loadProjectInstructions(workspace)).toBe("");
    await fs.writeFile(path.join(workspace, "AGENTS.md"), "  keep it small  \n");
    expect(await loadProjectInstructions(workspace)).toBe("keep it small");
    await fs.writeFile(path.join(workspace, "AGENTS.md"), "x".repeat(20_000));
    const loaded = await loadProjectInstructions(workspace);
    expect(loaded.length).toBeLessThan(13_000);
    expect(loaded).toContain("truncated");
    await fs.writeFile(path.join(workspace, "AGENTS.md"), "😀".repeat(20_000));
    const unicode = await loadProjectInstructions(workspace);
    expect(unicode).not.toContain("\uFFFD");
    expect(unicode).toContain("truncated");
    await fs.writeFile(path.join(workspace, "AGENTS.md"), "😀".repeat(7000));
    const withinLimit = await loadProjectInstructions(workspace);
    expect(withinLimit).toBe("😀".repeat(7000));
    expect(withinLimit).not.toContain("truncated");
  });

  test("rejects AGENTS.md symlinks that escape the workspace", async () => {
    if (process.platform === "win32") return;
    const outsideFile = path.join(path.dirname(workspace), `outside-agents-${path.basename(workspace)}.md`);
    await fs.writeFile(outsideFile, "TOP SECRET");
    await fs.symlink(outsideFile, path.join(workspace, "AGENTS.md"));
    expect(await loadProjectInstructions(workspace)).toBe("");
    await fs.unlink(outsideFile);
  });

  test("buildSystemPrompt includes mode, instruction-following guidance and project instructions", () => {
    const auto = buildSystemPrompt({ cwd: "/w", mode: "auto", projectInstructions: "rules" });
    expect(auto).toContain("Workspace: /w");
    expect(auto).toContain("auto: read, write, edit, bash, grep and glob");
    expect(auto).toContain("Follow the user's instructions");
    expect(auto).toContain("for questions, reviews or advice");
    expect(auto).toContain("recommend changes instead of editing files or running mutating commands");
    expect(auto).toContain("Do not make changes or run mutating commands the user did not ask for.");
    expect(auto).toContain("Project instructions (AGENTS.md):\nrules");
    const plan = buildSystemPrompt({ cwd: "/w", mode: "plan" });
    expect(plan).toContain("plan: read-only");
    expect(plan).toContain("read, grep and glob");
    expect(plan).not.toContain("question tool");
    expect(plan).not.toContain("Project instructions");
    const interactive = buildSystemPrompt({
      cwd: "/w",
      mode: "auto",
      interactiveQuestions: true,
    });
    expect(interactive).toContain("plus question to ask the user");
    expect(interactive).toContain("Use the question tool only when");
    expect(interactive).toContain("recommendation first");
    const interactivePlan = buildSystemPrompt({
      cwd: "/w",
      mode: "plan",
      interactiveQuestions: true,
    });
    expect(interactivePlan).toContain("plus question to clarify requirements");
    expect(interactivePlan).toContain("Do not make changes");
  });
});

test("agent ignores malformed diff metadata from custom tool runners", async () => {
  const badDiffs: unknown[] = [
    { path: "a", added: 1, removed: 0, truncated: false, rows: [{ left: { no: 1, text: "x", kind: "wat" } }] },
    { path: "a", added: 1, removed: 0, rows: [] },
    { path: "a", added: 1, removed: 0, truncated: false, rows: "nope" },
    { path: "a", added: 1, removed: 0, truncated: false, rows: [{}] },
    { path: "a", added: 1, removed: 0, truncated: false, rows: Array.from({ length: 501 }, () => ({ gap: true })) },
  ];
  for (const badDiff of badDiffs) {
    const provider = new ScriptedProvider([
      { events: [{ type: "tool_call", call: { id: "c1", name: "custom", arguments: "{}" } }] },
      { events: [{ type: "text", text: "done" }] },
    ]);
    const agent = new Agent({
      provider,
      model: "m",
      cwd: workspace,
      mode: "auto",
      toolRunner: async () => ({ content: "ok", meta: { diff: badDiff } }),
    });
    const events = await collect(agent, "run");
    const tool = events.find((event) => event.type === "tool");
    expect(tool?.type === "tool" ? tool.diff : "missing").toBeUndefined();
  }
});

test("agent falls back once on pre-output failure and sticks to fallback for the turn", async () => {
  const primary = new ScriptedProvider([{ events: [], error: "HTTP 429 rate limited" }]);
  const fallback = new ScriptedProvider([
    {
      events: [
        {
          type: "tool_call",
          call: {
            id: "fb1",
            name: "write",
            arguments: JSON.stringify({ path: "fallback.txt", content: "from fallback\n" }),
          },
        },
      ],
    },
    {
      events: [
        { type: "text", text: "done via fallback" },
        { type: "usage", usage: { inputTokens: 7, outputTokens: 3 } },
      ],
    },
  ]);
  const agent = new Agent({
    provider: primary,
    model: "primary-model",
    cwd: workspace,
    mode: "auto",
    fallback: { name: "backup", model: "backup-model", provider: fallback },
  });
  expect(agent.getFallback()).toEqual({ name: "backup", model: "backup-model" });
  const events = await collect(agent, "do work");
  expect(primary.requests).toHaveLength(1);
  expect(fallback.requests).toHaveLength(2);
  expect(fallback.requests.map((request) => request.model)).toEqual(["backup-model", "backup-model"]);
  expect(events[0]).toEqual({
    type: "fallback",
    name: "backup",
    model: "backup-model",
    reason: "HTTP 429 rate limited",
  });
  expect(events.at(-1)).toMatchObject({
    type: "turn_end",
    text: "done via fallback",
    steps: 2,
    usage: { inputTokens: 7, outputTokens: 3 },
  });
  expect(await fs.readFile(path.join(workspace, "fallback.txt"), "utf8")).toBe("from fallback\n");
});

test("agent does not touch fallback when primary succeeds and never falls back after output", async () => {
  const fallback = new ScriptedProvider([{ events: [{ type: "text", text: "unused" }] }]);
  const primary = new ScriptedProvider([{ events: [{ type: "text", text: "primary ok" }] }]);
  const agent = new Agent({
    provider: primary,
    model: "m",
    cwd: workspace,
    mode: "auto",
    fallback: { name: "backup", model: "b", provider: fallback },
  });
  const events = await collect(agent, "hi");
  expect(events.some((event) => event.type === "fallback")).toBe(false);
  expect(fallback.requests).toHaveLength(0);
  expect(events.at(-1)).toMatchObject({ type: "turn_end", text: "primary ok" });

  let fallbackCalls = 0;
  const partial: Provider = {
    id: "partial",
    async *stream() {
      yield { type: "text", text: "partial " };
      throw new Error("stream broke");
    },
  };
  const partialAgent = new Agent({
    provider: partial,
    model: "m",
    cwd: workspace,
    mode: "auto",
    fallback: {
      name: "backup",
      model: "b",
      provider: {
        id: "backup",
        async *stream() {
          fallbackCalls++;
          yield { type: "text", text: "should not happen" };
        },
      },
    },
  });
  const partialEvents = await collect(partialAgent, "hi");
  expect(partialEvents).toEqual([
    { type: "text", text: "partial " },
    { type: "error", message: "stream broke" },
  ]);
  expect(fallbackCalls).toBe(0);
});

test("agent reports both failures when fallback also fails and supports clearing it", async () => {
  const primary = new ScriptedProvider([{ events: [], error: "primary down" }]);
  const fallback = new ScriptedProvider([{ events: [], error: "backup down" }]);
  const agent = new Agent({
    provider: primary,
    model: "m",
    cwd: workspace,
    mode: "auto",
    fallback: { name: "backup", model: "b", provider: fallback },
  });
  const events = await collect(agent, "go");
  expect(events.map((event) => event.type)).toEqual(["fallback", "error"]);
  expect(events[1]).toEqual({
    type: "error",
    message: "fallback backup/b failed: backup down; primary failed: primary down",
  });
  agent.setFallback(undefined);
  expect(agent.getFallback()).toBeUndefined();
});

test("agent redo re-applies undone write/edit snapshots and new edits clear redo", async () => {
  const file = path.join(workspace, "a.txt");
  await fs.writeFile(file, "orig\n");
  const provider = new ScriptedProvider([
    {
      events: [
        {
          type: "tool_call",
          call: { id: "c1", name: "write", arguments: JSON.stringify({ path: "a.txt", content: "v1\n" }) },
        },
      ],
    },
    {
      events: [
        {
          type: "tool_call",
          call: {
            id: "c2",
            name: "edit",
            arguments: JSON.stringify({ path: "a.txt", old_string: "v1", new_string: "v2" }),
          },
        },
      ],
    },
    { events: [{ type: "text", text: "done" }] },
    {
      events: [
        {
          type: "tool_call",
          call: { id: "c3", name: "write", arguments: JSON.stringify({ path: "a.txt", content: "v3\n" }) },
        },
      ],
    },
    { events: [{ type: "text", text: "done again" }] },
  ]);
  const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
  await collect(agent, "edit");
  expect(await fs.readFile(file, "utf8")).toBe("v2\n");
  expect(agent.getUndoCount()).toBe(2);
  expect(agent.getRedoCount()).toBe(0);
  await expect(agent.redo()).rejects.toThrow("nothing to redo");
  expect(await agent.undo(2)).toEqual({ restored: ["a.txt", "a.txt"], remaining: 0 });
  expect(await fs.readFile(file, "utf8")).toBe("orig\n");
  expect(agent.getRedoCount()).toBe(2);
  expect(agent.getChanges()).toEqual([]);

  expect(await agent.redo(1)).toEqual({ restored: ["a.txt"], remaining: 1 });
  expect(await fs.readFile(file, "utf8")).toBe("v1\n");
  expect(agent.getChanges()).toEqual([{ path: "a.txt", added: 1, removed: 0, tool: "write" }]);
  expect(await agent.redo(1)).toEqual({ restored: ["a.txt"], remaining: 0 });
  expect(await fs.readFile(file, "utf8")).toBe("v2\n");
  expect(agent.getChanges()).toEqual([{ path: "a.txt", added: 2, removed: 1, tool: "edit" }]);
  expect(agent.getUndoCount()).toBe(2);

  await agent.undo(1);
  expect(await fs.readFile(file, "utf8")).toBe("v1\n");
  expect(agent.getRedoCount()).toBe(1);
  await collect(agent, "new write");
  expect(await fs.readFile(file, "utf8")).toBe("v3\n");
  expect(agent.getRedoCount()).toBe(0);
  await expect(agent.redo()).rejects.toThrow("nothing to redo");
});

test("agent redo is cleared by clear/load, blocked in plan mode and cancelled cleanly", async () => {
  const file = path.join(workspace, "a.txt");
  const provider = new ScriptedProvider([
    {
      events: [
        {
          type: "tool_call",
          call: { id: "c1", name: "write", arguments: JSON.stringify({ path: "a.txt", content: "new\n" }) },
        },
      ],
    },
    { events: [{ type: "text", text: "done" }] },
  ]);
  const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
  await collect(agent, "write");
  await agent.undo();
  expect(agent.getRedoCount()).toBe(1);
  await expect(agent.redo(0)).rejects.toThrow("positive integer");
  agent.setMode("plan");
  await expect(agent.redo()).rejects.toThrow("redo is not available in plan mode");
  agent.setMode("auto");

  const pending = agent.redo(1);
  agent.clear();
  await expect(pending).rejects.toThrow("redo cancelled");
  await expect(fs.stat(file)).rejects.toThrow();
  expect(agent.getRedoCount()).toBe(0);

  await agent.loadMessages([]);
  expect(agent.getRedoCount()).toBe(0);
  const aborted = new AbortController();
  aborted.abort();
  await expect(agent.redo(1, aborted.signal)).rejects.toThrow("redo cancelled");
});

test("ask mode requests approval only for write/edit/bash and respects denials", async () => {
  await fs.writeFile(path.join(workspace, "a.txt"), "alpha\n");
  const approvals: string[] = [];
  const executed: string[] = [];
  const provider = new ScriptedProvider([
    {
      events: [
        { type: "tool_call", call: { id: "r1", name: "read", arguments: JSON.stringify({ path: "a.txt" }) } },
        {
          type: "tool_call",
          call: { id: "w1", name: "write", arguments: JSON.stringify({ path: "b.txt", content: "beta\n" }) },
        },
        {
          type: "tool_call",
          call: { id: "b1", name: "bash", arguments: JSON.stringify({ command: "echo hi" }) },
        },
      ],
    },
    { events: [{ type: "text", text: "finished" }] },
  ]);
  const agent = new Agent({
    provider,
    model: "m",
    cwd: workspace,
    mode: "ask",
    approveTool: async (request) => {
      approvals.push(`${request.name}:${request.target}`);
      return true;
    },
    toolRunner: async (name) => {
      executed.push(name);
      return { content: `ok ${name}`, meta: name === "write" ? { lines: 1 } : {} };
    },
  });
  expect(provider.requests).toHaveLength(0);
  const events = await collect(agent, "do it");
  expect(approvals).toEqual(["write:b.txt", "bash:echo hi"]);
  expect(executed).toEqual(["read", "write", "bash"]);
  expect(provider.requests[0]?.system).toContain("ask: read, grep and glob");
  expect(provider.requests[0]?.system).toContain("write, edit and bash require explicit user approval");
  expect(events.at(-1)).toMatchObject({ type: "turn_end", text: "finished", tools: 3 });

  const deniedApprovals: string[] = [];
  const deniedExecuted: string[] = [];
  const deniedProvider = new ScriptedProvider([
    {
      events: [
        {
          type: "tool_call",
          call: { id: "w1", name: "write", arguments: JSON.stringify({ path: "denied.txt", content: "no\n" }) },
        },
        { type: "tool_call", call: { id: "r1", name: "read", arguments: JSON.stringify({ path: "a.txt" }) } },
      ],
    },
    { events: [{ type: "text", text: "after denial" }] },
  ]);
  const deniedAgent = new Agent({
    provider: deniedProvider,
    model: "m",
    cwd: workspace,
    mode: "ask",
    approveTool: async (request) => {
      deniedApprovals.push(request.name);
      return false;
    },
    toolRunner: async (name) => {
      deniedExecuted.push(name);
      return { content: `ok ${name}` };
    },
  });
  const deniedEvents = await collect(deniedAgent, "try");
  expect(deniedApprovals).toEqual(["write"]);
  expect(deniedExecuted).toEqual(["read"]);
  expect(deniedEvents.some((event) => event.type === "fallback")).toBe(false);
  const toolMessages = deniedAgent.messages.filter(
    (message): message is ToolMessage => message.role === "tool",
  );
  expect(toolMessages[0]?.isError).toBe(true);
  expect(toolMessages[0]?.content).toContain("Permission denied by the user for write");
  await expect(fs.stat(path.join(workspace, "denied.txt"))).rejects.toThrow();
  expect(deniedAgent.getUndoCount()).toBe(0);
});

test("ask mode denies mutating tools when no approver is attached", async () => {
  const provider = new ScriptedProvider([
    {
      events: [
        {
          type: "tool_call",
          call: { id: "w1", name: "edit", arguments: JSON.stringify({ path: "a.txt", old_string: "a", new_string: "b" }) },
        },
      ],
    },
    { events: [{ type: "text", text: "explained" }] },
  ]);
  const executed: string[] = [];
  const agent = new Agent({
    provider,
    model: "m",
    cwd: workspace,
    mode: "ask",
    toolRunner: async (name) => {
      executed.push(name);
      return { content: "ok" };
    },
  });
  await collect(agent, "edit");
  expect(executed).toEqual([]);
  const message = agent.messages.find(
    (entry): entry is ToolMessage => entry.role === "tool",
  );
  expect(message?.isError).toBe(true);
  expect(message?.content).toContain("ask mode requires interactive approval");
});

test("agent fails over on empty primary responses and reports empty/broken fallbacks", async () => {
  const primary = new ScriptedProvider([{ events: [] }]);
  const fallback = new ScriptedProvider([{ events: [{ type: "text", text: "recovered" }] }]);
  const agent = new Agent({
    provider: primary,
    model: "m",
    cwd: workspace,
    mode: "auto",
    fallback: { name: "backup", model: "b", provider: fallback },
  });
  const events = await collect(agent, "go");
  expect(events[0]).toEqual({
    type: "fallback",
    name: "backup",
    model: "b",
    reason: "provider returned no content",
  });
  expect(events.at(-1)).toMatchObject({ type: "turn_end", text: "recovered" });

  const emptyPrimary = new ScriptedProvider([{ events: [] }]);
  const emptyFallback = new ScriptedProvider([{ events: [] }]);
  const bothEmpty = new Agent({
    provider: emptyPrimary,
    model: "m",
    cwd: workspace,
    mode: "auto",
    fallback: { name: "backup", model: "b", provider: emptyFallback },
  });
  const failed = await collect(bothEmpty, "go");
  expect(failed.map((event) => event.type)).toEqual(["fallback", "error"]);
  expect(failed[1]).toEqual({
    type: "error",
    message:
      "fallback backup/b failed: provider returned no content; primary failed: provider returned no content",
  });

  let fallbackCalls = 0;
  const toolThenError: Provider = {
    id: "tool-then-error",
    async *stream() {
      yield {
        type: "tool_call",
        call: { id: "t1", name: "write", arguments: JSON.stringify({ path: "x.txt", content: "x" }) },
      };
      throw new Error("stream died after tool call");
    },
  };
  const afterTool = new Agent({
    provider: toolThenError,
    model: "m",
    cwd: workspace,
    mode: "auto",
    fallback: {
      name: "backup",
      model: "b",
      provider: {
        id: "backup",
        async *stream() {
          fallbackCalls++;
          yield { type: "text", text: "wrong" };
        },
      },
    },
  });
  const afterToolEvents = await collect(afterTool, "go");
  expect(afterToolEvents.some((event) => event.type === "fallback")).toBe(false);
  expect(afterToolEvents.at(-1)).toEqual({
    type: "error",
    message: "stream died after tool call",
  });
  expect(fallbackCalls).toBe(0);
  await expect(fs.stat(path.join(workspace, "x.txt"))).rejects.toThrow();
});

test("sticky fallback failure on a later step reports both reasons", async () => {
  const primary = new ScriptedProvider([{ events: [], error: "primary down" }]);
  const fallback = new ScriptedProvider([
    {
      events: [
        {
          type: "tool_call",
          call: {
            id: "f1",
            name: "write",
            arguments: JSON.stringify({ path: "later.txt", content: "ok\n" }),
          },
        },
      ],
    },
    { events: [], error: "later failure" },
  ]);
  const agent = new Agent({
    provider: primary,
    model: "m",
    cwd: workspace,
    mode: "auto",
    fallback: { name: "backup", model: "b", provider: fallback },
  });
  const events = await collect(agent, "go");
  expect(events.some((event) => event.type === "turn_end")).toBe(false);
  expect(events.at(-1)).toEqual({
    type: "error",
    message: "fallback backup/b failed: later failure; primary failed: primary down",
  });
  expect(await fs.readFile(path.join(workspace, "later.txt"), "utf8")).toBe("ok\n");
});

test("agent clears fallback when primary switches to the same provider/model", async () => {
  const fallbackProvider: Provider = {
    id: "fallback",
    async *stream() {
      yield { type: "text", text: "fallback" };
    },
  };
  const primary: Provider = { id: "primary", async *stream() {} };
  const make = () =>
    new Agent({
      provider: primary,
      providerName: "openai",
      model: "base-model",
      cwd: workspace,
      mode: "auto",
      fallback: { name: "backup", model: "backup-model", provider: fallbackProvider },
    });

  const byModel = make();
  byModel.setModel("base-2");
  expect(byModel.getFallback()).toEqual({ name: "backup", model: "backup-model" });
  byModel.setProvider({ id: "backup", async *stream() {} }, "backup");
  expect(byModel.getFallback()).toEqual({ name: "backup", model: "backup-model" });
  byModel.setModel("backup-model");
  expect(byModel.getFallback()).toBeUndefined();

  const byProvider = make();
  byProvider.setProvider({ id: "backup", async *stream() {} }, "backup");
  expect(byProvider.getFallback()).toEqual({ name: "backup", model: "backup-model" });
  byProvider.setModel("backup-model");
  expect(byProvider.getFallback()).toBeUndefined();

  const sameProviderModel = new Agent({
    provider: primary,
    providerName: "openai",
    model: "m1",
    cwd: workspace,
    mode: "auto",
    fallback: { name: "openai", model: "m2", provider: fallbackProvider },
  });
  sameProviderModel.setModel("m2");
  expect(sameProviderModel.getFallback()).toBeUndefined();
});

test("successful write clears redo even when the prior snapshot is unavailable", async () => {
  const file = path.join(workspace, "redo-big.txt");
  await fs.writeFile(file, "orig\n");
  const provider = new ScriptedProvider([
    {
      events: [
        {
          type: "tool_call",
          call: {
            id: "c1",
            name: "write",
            arguments: JSON.stringify({ path: "redo-big.txt", content: "v1\n" }),
          },
        },
      ],
    },
    { events: [{ type: "text", text: "first" }] },
    {
      events: [
        {
          type: "tool_call",
          call: {
            id: "c2",
            name: "write",
            arguments: JSON.stringify({ path: "redo-big.txt", content: "v2\n" }),
          },
        },
      ],
    },
    { events: [{ type: "text", text: "second" }] },
  ]);
  const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
  await collect(agent, "first write");
  expect(await fs.readFile(file, "utf8")).toBe("v1\n");
  await agent.undo();
  expect(agent.getRedoCount()).toBe(1);
  expect(await fs.readFile(file, "utf8")).toBe("orig\n");
  // Simulate a large pre-existing file so the next write has no undo snapshot.
  await fs.writeFile(file, Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
  await collect(agent, "second write");
  expect(await fs.readFile(file, "utf8")).toBe("v2\n");
  expect(agent.getUndoCount()).toBe(0);
  expect(agent.getRedoCount()).toBe(0);
  await expect(agent.redo()).rejects.toThrow("nothing to redo");
});

test("redo rejects sensitive paths when sensitive access is disabled", async () => {
  const provider = new ScriptedProvider([
    {
      events: [
        {
          type: "tool_call",
          call: { id: "c1", name: "write", arguments: JSON.stringify({ path: ".env", content: "S=1\n" }) },
        },
      ],
    },
    { events: [{ type: "text", text: "done" }] },
  ]);
  const agent = new Agent({
    provider,
    model: "m",
    cwd: workspace,
    mode: "auto",
    allowSensitive: true,
  });
  await collect(agent, "write env");
  await agent.undo();
  expect(agent.getRedoCount()).toBe(1);
  agent.setAllowSensitive(false);
  await expect(agent.redo()).rejects.toThrow("sensitive path");
  expect(agent.getRedoCount()).toBe(1);
  expect(agent.getUndoCount()).toBe(0);
  agent.setAllowSensitive(true);
  expect(await agent.redo()).toEqual({ restored: [".env"], remaining: 0 });
  expect(await fs.readFile(path.join(workspace, ".env"), "utf8")).toBe("S=1\n");
});

test("ask mode approval does not bypass sensitive-path protection", async () => {
  const approvals: string[] = [];
  const provider = new ScriptedProvider([
    {
      events: [
        {
          type: "tool_call",
          call: {
            id: "w1",
            name: "write",
            arguments: JSON.stringify({ path: ".env", content: "SECRET=1\n" }),
          },
        },
      ],
    },
    { events: [{ type: "text", text: "blocked" }] },
  ]);
  const agent = new Agent({
    provider,
    model: "m",
    cwd: workspace,
    mode: "ask",
    approveTool: async (request) => {
      approvals.push(`${request.name}:${request.target}`);
      return true;
    },
  });
  await collect(agent, "try secret write");
  expect(approvals).toEqual(["write:.env"]);
  const toolMessage = agent.messages.find(
    (message): message is ToolMessage => message.role === "tool",
  );
  expect(toolMessage?.isError).toBe(true);
  expect(toolMessage?.content).toContain("sensitive");
  await expect(fs.stat(path.join(workspace, ".env"))).rejects.toThrow();
  expect(agent.getUndoCount()).toBe(0);
});

test("both-fail fallback errors collapse multiline provider messages", async () => {
  const primary = new ScriptedProvider([{ events: [], error: "primary down\nline 2 \x1b[31mred" }]);
  const fallback = new ScriptedProvider([{ events: [], error: "backup down\nline 2" }]);
  const agent = new Agent({
    provider: primary,
    model: "m",
    cwd: workspace,
    mode: "auto",
    fallback: { name: "backup", model: "b", provider: fallback },
  });
  const events = await collect(agent, "go");
  expect(events.at(-1)).toEqual({
    type: "error",
    message:
      "fallback backup/b failed: backup down line 2; primary failed: primary down line 2 red",
  });
});
