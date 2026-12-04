// SPDX-License-Identifier: Apache-2.0

/**
 * The slice of HTTP Structured Field Values (RFC 9651) written into a header: a List of Inner
 * Lists of strings, e.g. `("@acme/notion" "export_all"), ("@acme/crm" "créer")`. A string is an
 * sf-string (`"…"`) when printable ASCII, else a Display String (`%"…"`, lowercase percent-encoded
 * UTF-8). No parameters, no other item type: the parser refuses what the serializer never writes.
 */

const encoder = new TextEncoder();
// `ignoreBOM` keeps a leading U+FEFF in the output instead of dropping it, so it round-trips.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

function serializeString(value: string): string {
  if (PRINTABLE_ASCII.test(value)) return `"${value.replace(/[\\"]/g, "\\$&")}"`;
  const bytes = [...encoder.encode(value)].map((b) =>
    b >= 0x20 && b <= 0x7e && b !== 0x25 && b !== 0x22
      ? String.fromCharCode(b)
      : `%${b.toString(16).padStart(2, "0")}`,
  );
  return `%"${bytes.join("")}"`;
}

/** Serializes inner lists of strings as one List; an empty list of lists is `""`. */
export function serializeStringListOfLists(lists: readonly (readonly string[])[]): string {
  return lists.map((items) => `(${items.map(serializeString).join(" ")})`).join(", ");
}

const STRING = String.raw`"(?:[\x20\x21\x23-\x5b\x5d-\x7e]|\\["\\])*"`;
const DISPLAY_STRING = String.raw`%"(?:[\x20\x21\x23\x24\x26-\x7e]|%[0-9a-f]{2})*"`;
const ITEM = `(?:${STRING}|${DISPLAY_STRING})`;
const INNER_LIST = String.raw`\( *(?:${ITEM}(?: +${ITEM})*)? *\)`;
const LIST = new RegExp(String.raw`^ *(?:${INNER_LIST}(?:[ \t]*,[ \t]*${INNER_LIST})*[ \t]*)?$`);

function parseString(item: string): string {
  if (item[0] === '"') return item.slice(1, -1).replace(/\\(.)/g, "$1");
  const bytes = [...item.slice(2, -1).matchAll(/%(..)|./g)].map((m) =>
    m[1] ? parseInt(m[1], 16) : m[0].charCodeAt(0),
  );
  return decoder.decode(new Uint8Array(bytes));
}

/** Parses what {@link serializeStringListOfLists} writes; throws on anything else. */
export function parseStringListOfLists(value: string): string[][] {
  if (!LIST.test(value)) throw new Error("Invalid structured field list");
  return [...value.matchAll(new RegExp(INNER_LIST, "g"))].map((inner) =>
    [...inner[0].matchAll(new RegExp(ITEM, "g"))].map((item) => parseString(item[0])),
  );
}
