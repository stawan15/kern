import { expect, test } from "bun:test";
import { parseSSE } from "../src/util/sse.ts";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const out: string[] = [];
  for await (const event of parseSSE(stream)) out.push(event);
  return out;
}

test("parseSSE handles split chunks, CRLF, comments and multi-line data", async () => {
  const events = await collect(
    streamOf([
      ": comment\n",
      "data: hel",
      "lo\n\n",
      "event: message\r\ndata: {\"a\":1}\r\n\r\n",
      "data: one\ndata: two\n\n",
      "data: tail",
    ]),
  );
  expect(events).toEqual(["hello", '{"a":1}', "one\ntwo", "tail"]);
});

test("parseSSE stops when aborted", async () => {
  const controller = new AbortController();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(encoder.encode("data: first\n\n"));
    },
  });
  const iter = parseSSE(stream, controller.signal);
  expect((await iter.next()).value).toBe("first");
  controller.abort();
  await expect(iter.next()).rejects.toThrow("aborted");
});

test("parseSSE stops between events buffered in one chunk after abort", async () => {
  const controller = new AbortController();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(encoder.encode("data: first\n\ndata: second\n\n"));
    },
  });
  const iter = parseSSE(stream, controller.signal);
  expect((await iter.next()).value).toBe("first");
  controller.abort();
  await expect(iter.next()).rejects.toThrow("aborted");
});

test("parseSSE cancels the underlying stream when consumer stops early", async () => {
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("data: first\n\ndata: second\n\n"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const iter = parseSSE(stream);
  expect((await iter.next()).value).toBe("first");
  await iter.return(undefined);
  expect(cancelled).toBe(true);
});
