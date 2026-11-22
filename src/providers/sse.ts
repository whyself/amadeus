export interface SseEvent {
  readonly event: string | undefined;
  readonly data: string;
}

function flushEvent(
  eventName: string | undefined,
  dataLines: string[],
): SseEvent | null {
  if (dataLines.length === 0) return null;
  return {
    event: eventName,
    data: dataLines.join("\n"),
  };
}

export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncIterable<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let pendingCr = false;
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const handleLine = (line: string): SseEvent | null => {
    if (line.length === 0) {
      const event = flushEvent(currentEvent, dataLines);
      currentEvent = undefined;
      dataLines = [];
      return event;
    }

    if (line.startsWith(":")) return null;

    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let fieldValue = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (fieldValue.startsWith(" ")) {
      fieldValue = fieldValue.slice(1);
    }

    if (field === "event") {
      currentEvent = fieldValue;
    } else if (field === "data") {
      dataLines.push(fieldValue);
    }
    return null;
  };

  try {
    while (true) {
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError");
      }

      const { done, value } = await reader.read();
      if (done) break;

      let chunk = decoder.decode(value, { stream: true });
      if (pendingCr) {
        if (chunk.startsWith("\n")) {
          chunk = chunk.slice(1);
        }
        pendingCr = false;
      }

      buffer += chunk;
      let start = 0;

      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch === "\n") {
          const event = handleLine(buffer.slice(start, i));
          if (event) yield event;
          start = i + 1;
        } else if (ch === "\r") {
          const event = handleLine(buffer.slice(start, i));
          if (event) yield event;
          if (i + 1 < buffer.length) {
            if (buffer[i + 1] === "\n") {
              i++;
            }
          } else {
            pendingCr = true;
          }
          start = i + 1;
        }
      }

      buffer = buffer.slice(start);
    }

    decoder.decode();
  } finally {
    reader.releaseLock();
  }
}
