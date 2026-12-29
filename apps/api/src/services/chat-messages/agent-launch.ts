// SPDX-License-Identifier: Apache-2.0

// A composer agent launch, resolved into its instructions by `prompts/get`.

import { jsonRpcErrorOf, ProtocolErrorCode } from "@appstrate/mcp-transport";
import { badGateway, conflict, invalidRequest } from "@appstrate/core/api-errors";
import { platformToolName } from "@appstrate/core/integration";
import { AGENT_PROMPT_PART_TYPE, agentPromptDataSchema } from "@appstrate/core/chat-message";
import { submittedText } from "@appstrate/shared-types/chat/message-text";
import { logger } from "../../lib/logger.ts";
import { withCallerClient, type OpenCaller } from "./platform-connection.ts";
import { START_RUN_TOOL } from "./run-tools.ts";

const AGENT_LAUNCH_MAX_BYTES = 64 * 1024;

/**
 * Heads the instructions, whose `start_run` call is written for every MCP client: only the chat's
 * takes `answer_to`, and it refuses the call copied without it.
 */
const CHAT_LAUNCH_NOTE = `Add \`answer_to\` to the \`start_run\` call below, your tool \`${platformToolName("start_run")}\`: this chat requires it.`;

/** Characters of earlier launch instructions replayed on a later turn, most recent first; older ones become a stub. */
export const AGENT_LAUNCH_REPLAY_BUDGET_CHARS = 64_000;

export interface AgentLaunch {
  name: string;
  title: string;
  instructions: string;
}

/** Refuses, `409`, what launches an agent for a message that does not hold `start_run`. */
export function assertLaunches(tools: { names: ReadonlySet<string> }): void {
  if (tools.names.has(START_RUN_TOOL)) return;
  throw conflict(
    "agent_launch_not_held",
    "This assistant cannot launch agents: check the `start_run` tool of Appstrate on its page.",
  );
}

/**
 * The agent launch a submitted message carries, its instructions what `prompts/get` answers. An
 * unknown or unlaunchable name, or instructions over {@link AGENT_LAUNCH_MAX_BYTES} (counted as
 * rendered, request included), is a 400; a message that holds no `start_run` to launch it with
 * (`tools`), a 409; a platform server that fails to answer, a 502.
 */
export async function resolveAgentLaunch(
  parts: readonly { type: string; text?: unknown; data?: unknown }[],
  openCaller: OpenCaller,
  tools: Promise<{ names: ReadonlySet<string> }>,
): Promise<AgentLaunch | null> {
  const part = parts.find(({ type }) => type === AGENT_PROMPT_PART_TYPE);
  const launch = agentPromptDataSchema.safeParse(part?.data);
  if (!launch.success) return null;
  assertLaunches(await tools);
  const { name, title } = launch.data;
  const instructions = await withCallerClient(
    openCaller,
    async (client, signal) => {
      const request = submittedText(parts, { omitAgent: true });
      try {
        const result = await client.getPrompt({ name, arguments: { request } }, { signal });
        return result.messages
          .flatMap((entry) => (entry.content.type === "text" ? [entry.content.text] : []))
          .join("\n\n");
      } catch (err) {
        // The server answers one `-32602` for a name it does not serve and for one it cannot launch.
        if (jsonRpcErrorOf(err)?.code === ProtocolErrorCode.InvalidParams) {
          throw invalidRequest(
            `"${name}" is not an agent this conversation can launch.`,
            "message",
          );
        }
        logger.warn("prompts/get failed — agent launch refused", {
          name,
          err: String(err),
        });
        throw badGateway("The platform's MCP server could not read the agent.");
      }
    },
    (err) => {
      logger.warn("agent launch connection unavailable", { name, err: String(err) });
      throw badGateway("The platform's MCP server could not be reached.");
    },
  );
  if (Buffer.byteLength(instructions) > AGENT_LAUNCH_MAX_BYTES) {
    throw invalidRequest(
      `The launch instructions of "${name}" exceed ${AGENT_LAUNCH_MAX_BYTES / 1024} KB. They include your request: a shorter one may fit.`,
      "message",
    );
  }
  if (instructions === "")
    throw invalidRequest(`The agent "${name}" gave no launch instructions.`, "message");
  return { name, title, instructions: `${CHAT_LAUNCH_NOTE}\n\n${instructions}` };
}

/** What the model reads in place of a launch whose instructions fell out of the replay budget. */
export function droppedLaunchText(name: string, title: string): string {
  return `[The agent "${title}" (${name}) was launched here earlier. Its launch instructions were dropped from this history to bound its size; launch it again if it is needed.]`;
}
