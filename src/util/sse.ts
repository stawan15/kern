/**
 * Parses a Server-Sent Events byte stream into complete `data` payloads.
 * Handles chunks split mid-line, CRLF, multiple data lines per event and
 * keeps only the data field (comments/event/id lines are ignored).
 */
export async function* parseSSE(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  let finished = false;

  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });

  const feedLine = (rawLine: string): string | null => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      if (dataLines.length === 0) return null;
      const event = dataLines.join("\n");
      dataLines = [];
      return event;
    }
    if (line.startsWith("data:")) {
      let value = line.slice(5);
      if (value.startsWith(" ")) value = value.slice(1);
      dataLines.push(value);
    }
    return null;
  };

  try {
    while (true) {
      if (signal?.aborted) throw new Error("aborted");
      const { value, done } = await reader.read();
      if (signal?.aborted) throw new Error("aborted");
      if (done) {
        finished = true;
        break;
      }
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const event = feedLine(line);
        if (event !== null) {
          if (signal?.aborted) throw new Error("aborted");
          yield event;
        }
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const event = feedLine(buffer);
      if (event !== null) yield event;
    }
    if (dataLines.length > 0) yield dataLines.join("\n");
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!finished) {
      try {
        await reader.cancel();
      } catch {
        // stream already errored or was cancelled
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
}
