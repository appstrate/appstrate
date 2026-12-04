// SPDX-License-Identifier: Apache-2.0

/**
 * The slice of HTTP Structured Field Values (RFC 9651) the platform writes into a header: a List
 * of Inner Lists of strings, e.g. `("@acme/notion" "export_all"), ("@acme/crm" "créer")`.
 *
 * A string is a Sf-String (`"…"`, `\` and `"` escaped) when it is printable ASCII, else a Display
 * String (`%"…"`, UTF-8 percent-encoded in lowercase hex, `%` and `"` encoded too). No parameters,
 * no other item type: the parser refuses what the serializer never writes.
 */

const encoder = new TextEncoder();
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

function serializeString(value: string): string {
  if (PRINTABLE_ASCII.test(value)) {
    return `"${value.replace(/[\\"]/g, "\\$&")}"`;
  }
  let out = '%"';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    const plain = code >= 0x20 && code <= 0x7e && char !== "%" && char !== '"';
    out += plain
      ? char
      : [...encoder.encode(char)].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
  }
  return `${out}"`;
}

/** Serializes inner lists of strings as one List; an empty list of lists is `""`. */
export function serializeStringListOfLists(lists: readonly (readonly string[])[]): string {
  return lists.map((items) => `(${items.map(serializeString).join(" ")})`).join(", ");
}

class Cursor {
  pos = 0;
  constructor(readonly input: string) {}
  fail(reason: string): never {
    throw new Error(`Invalid structured field list at ${this.pos}: ${reason}`);
  }
  peek(): string | undefined {
    return this.input[this.pos];
  }
  skip(chars: string): void {
    while (this.pos < this.input.length && chars.includes(this.input[this.pos]!)) this.pos++;
  }
}

function parseString(cur: Cursor): string {
  const display = cur.peek() === "%";
  if (display) cur.pos++;
  if (cur.peek() !== '"') cur.fail("a string must start with a double quote");
  cur.pos++;
  let out = "";
  const bytes: number[] = [];
  const flush = () => {
    if (bytes.length > 0) {
      out += new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
      bytes.length = 0;
    }
  };
  for (;;) {
    const char = cur.peek();
    if (char === undefined) cur.fail("unterminated string");
    cur.pos++;
    if (char === '"') {
      try {
        flush();
      } catch {
        cur.fail("a display string must be valid UTF-8");
      }
      return out;
    }
    const code = char.charCodeAt(0);
    if (code < 0x20 || code > 0x7e) cur.fail("a string holds printable ASCII only");
    if (display && char === "%") {
      const hex = cur.input.slice(cur.pos, cur.pos + 2);
      if (!/^[0-9a-f]{2}$/.test(hex)) cur.fail("a percent-encoding is two lowercase hex digits");
      bytes.push(parseInt(hex, 16));
      cur.pos += 2;
      continue;
    }
    try {
      flush();
    } catch {
      cur.fail("a display string must be valid UTF-8");
    }
    if (!display && char === "\\") {
      const escaped = cur.peek();
      if (escaped !== '"' && escaped !== "\\") cur.fail("only a quote or a backslash is escaped");
      cur.pos++;
      out += escaped;
    } else {
      out += char;
    }
  }
}

/** Parses what {@link serializeStringListOfLists} writes; throws on anything else. */
export function parseStringListOfLists(value: string): string[][] {
  const cur = new Cursor(value);
  const lists: string[][] = [];
  cur.skip(" \t");
  if (cur.pos === value.length) return lists;
  for (;;) {
    if (cur.peek() !== "(") cur.fail("a member must be an inner list");
    cur.pos++;
    const items: string[] = [];
    for (;;) {
      cur.skip(" ");
      if (cur.peek() === ")") {
        cur.pos++;
        break;
      }
      items.push(parseString(cur));
      const next = cur.peek();
      if (next !== " " && next !== ")") cur.fail("items are separated by spaces");
    }
    lists.push(items);
    cur.skip(" \t");
    if (cur.pos === value.length) return lists;
    if (cur.peek() !== ",") cur.fail("members are separated by commas");
    cur.pos++;
    cur.skip(" \t");
    if (cur.pos === value.length) cur.fail("a trailing comma");
  }
}
