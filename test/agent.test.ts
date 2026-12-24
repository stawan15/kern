import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Agent, type AgentEvent } from "../src/agent/loop.ts";
import { buildSystemPrompt, loadProjectInstructions } from "../src/agent/prompt.ts";
import type { ChatRequest, Provider, StreamEvent } from "../src/types.ts";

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
    expect(provider.requests[0]?.system).toContain("auto:");
    expect(provider.requests[0]?.tools.map((t) => t.name)).toEqual(["read", "write", "edit", "bash"]);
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

  test("clear resets messages", async () => {
    const provider = new ScriptedProvider([{ events: [{ type: "text", text: "ok" }] }]);
    const agent = new Agent({ provider, model: "m", cwd: workspace, mode: "auto" });
    await collect(agent, "hi");
    agent.clear();
    expect(agent.messages).toEqual([]);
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

  test("buildSystemPrompt includes mode and project instructions", () => {
    const auto = buildSystemPrompt({ cwd: "/w", mode: "auto", projectInstructions: "rules" });
    expect(auto).toContain("Workspace: /w");
    expect(auto).toContain("auto: read, write, edit and bash");
    expect(auto).toContain("Project instructions (AGENTS.md):\nrules");
    const plan = buildSystemPrompt({ cwd: "/w", mode: "plan" });
    expect(plan).toContain("plan: read-only");
    expect(plan).not.toContain("Project instructions");
  });
});
