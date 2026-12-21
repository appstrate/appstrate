// SPDX-License-Identifier: Apache-2.0

/**
 * The resources a tool result links to, read from the runner that returned it while its call is
 * answered: only the sidecar reaches that runner, so a link sent as is could never be read.
 */

import { MCP_RESOURCE_MAX_ITEMS } from "@appstrate/core/mcp-result";
import { SIDECAR_TOOL_RESULT_MAX_BYTES } from "@appstrate/core/sidecar-types";
import {
  isRequestTimeout,
  scrubSecretMaterial,
  type AppstrateMcpClient,
  type CallToolResult,
} from "@appstrate/mcp-transport";

type Block = CallToolResult["content"][number];
type Link = Extract<Block, { type: "resource_link" }>;

/** Most characters a notice quotes of a link's URI, and of its server's error. */
const NOTICE_URI_CHARS = 2048;
const NOTICE_ERROR_CHARS = 500;
/** Room kept free: what the longest notice weighs. */
const NOTICE_ROOM_BYTES = 16 * 1024;

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

const notice = (link: Link, why: string): Block => ({
  type: "text",
  text: `[The resource ${link.uri.slice(0, NOTICE_URI_CHARS)} this result links to was not read: ${why}]`,
});

/**
 * `result` with each `resource_link` replaced by the `resource` blocks its URI reads as, or by a
 * text saying why it was not read. The whole weighs at most `maxBytes`, given a `result` that does:
 * a resource over what is left is refused whole, and once nothing is left the other links stay
 * links, counted in a last text. A server that lets one read time out is asked for no other.
 */
export async function withLinkedResources(
  result: CallToolResult,
  client: Pick<AppstrateMcpClient, "readResource">,
  opts: { signal?: AbortSignal; maxBytes?: number },
): Promise<CallToolResult> {
  if (!result.content.some((block) => block.type === "resource_link")) return result;
  const { signal, maxBytes = SIDECAR_TOOL_RESULT_MAX_BYTES } = opts;
  let room = maxBytes - jsonBytes(result) - NOTICE_ROOM_BYTES;
  let silent = false;
  let left = 0;

  const read = async (link: Link): Promise<Block[]> => {
    if (silent) return [notice(link, "its server stopped answering such reads")];
    let contents;
    try {
      ({ contents } = await client.readResource(
        { uri: link.uri },
        { ...(signal ? { signal } : {}) },
      ));
    } catch (err) {
      signal?.throwIfAborted();
      silent = isRequestTimeout(err);
      const said = scrubSecretMaterial(err instanceof Error ? err.message : String(err));
      return [notice(link, said.slice(0, NOTICE_ERROR_CHARS))];
    }
    if (contents.length === 0) return [notice(link, "it is empty")];
    if (contents.length > MCP_RESOURCE_MAX_ITEMS) {
      return [notice(link, `it holds more than ${MCP_RESOURCE_MAX_ITEMS} parts`)];
    }
    const mimeType = link.mimeType;
    const blocks = contents.map((item): Block => ({
      type: "resource",
      resource: { ...(mimeType ? { mimeType } : {}), ...item },
      ...(link.annotations ? { annotations: link.annotations } : {}),
    }));
    return jsonBytes(blocks) <= room
      ? blocks
      : [notice(link, `with it, the result would weigh over ${maxBytes} bytes; ask for less`)];
  };

  const content: Block[] = [];
  for (const block of result.content) {
    if (block.type !== "resource_link") {
      content.push(block);
    } else if (room <= 0) {
      content.push(block);
      left++;
    } else {
      const blocks = await read(block);
      room -= jsonBytes(blocks);
      content.push(...blocks);
    }
  }
  if (left > 0) {
    content.push({
      type: "text",
      text: `[${left} of the resources this result links to were not read: it already weighs what a result may, ${maxBytes} bytes.]`,
    });
  }
  return { ...result, content };
}
