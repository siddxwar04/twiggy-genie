// Reads a text/event-stream body. The server writes each event as
//
//   event: <name>
//   data: <one line of JSON>
//   <blank line>
//
// Bytes arrive in pieces of any size, so the text is collected until a blank line shows
// that one whole event is there.

export interface StreamEvent {
  type: string;
  [field: string]: unknown;
}

/** Takes the whole events out of `buffer` and returns them with the unfinished rest. */
export function takeEvents(buffer: string): { events: StreamEvent[]; rest: string } {
  const blocks = buffer.split('\n\n');
  const rest = blocks.pop() ?? '';
  const events: StreamEvent[] = [];
  for (const block of blocks) {
    let type = '';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) type = line.slice(7).trim();
      else if (line.startsWith('data: ')) data += line.slice(6);
      // Lines that start with ":" are comments the server sends to keep the connection open.
    }
    if (type === '' || data === '') continue;
    try {
      const fields: unknown = JSON.parse(data);
      if (typeof fields === 'object' && fields !== null) events.push({ ...fields, type });
    } catch {
      // A piece that is not JSON is dropped; the stream goes on.
    }
  }
  return { events, rest };
}
