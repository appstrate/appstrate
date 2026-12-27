// SPDX-License-Identifier: Apache-2.0

/** A message's `read_resource`: the results it keeps, and any resource of the platform. */

import { offerScopeOf } from "@appstrate/core/connect-offer";
import { isFileUri } from "@appstrate/core/file-uri";
import { spaceIdRefusal } from "@appstrate/core/mcp-spaces";
import { parseSkillUri } from "@appstrate/core/skill-address";
import type { AppstrateMcpClient } from "@appstrate/mcp-transport";
import { untilAborted, type ExtensionFactory } from "@appstrate/runner-pi";
import type { FileDelivery } from "@appstrate/runner-pi/file-input";
import type { LargeResultStore } from "@appstrate/runner-pi/large-result";
import type { TurnPdfInput } from "@appstrate/runner-pi/pdf-input";
import {
  readableResources,
  toPiToolResult,
  withTurnBudgetNote,
} from "@appstrate/runner-pi/platform-result";
import {
  READ_RESOURCE_TOOL,
  readResourceToolFactory,
  type ReadResourceToolOptions,
} from "@appstrate/runner-pi/read-resource-tool";
import type { PiToolResult, PiTurnBudget } from "./tool-result.ts";
import type { TurnSpaces } from "./turn-spaces.ts";

/** Where a message keeps the results too large for its model, and what reads them back. */
export interface MessageLargeResults {
  budget: ReturnType<LargeResultStore["open"]>;
  read: ReadResourceToolOptions["resolve"];
}

/**
 * A large result the message kept (`appstrate://tool-output/…`) is read by range or by pattern from
 * the message's own store, the only owner its resolver names. Anything else is read whole, by
 * `resources/read` on the platform's server, the only one it reaches: a skill's `SKILL.md` or one of
 * its files by its `skill://` URI, a file by its `appfile://`. A message whose run is over reads
 * nothing of the platform.
 */
export function messageReadResource(message: {
  client: () => Promise<AppstrateMcpClient>;
  organization: TurnSpaces;
  fileDelivery: FileDelivery;
  pdfInput?: TurnPdfInput;
  largeResults: MessageLargeResults;
  signal: AbortSignal;
  turnBudget: PiTurnBudget;
}): ExtensionFactory {
  const { signal, turnBudget, organization, largeResults } = message;
  return readResourceToolFactory({
    description:
      "Read a resource of the Appstrate platform by its URI, such as a skill's SKILL.md or one of its files (`skill://…`). Returns bounded text, images or PDFs for the current model. Other formats return a description. A tool result too large to show inline (`appstrate://tool-output/…`) is read by range (`offset`, `limit`) or by literal `pattern`, during the turn that produced it.",
    uriDescription:
      "The resource URI. A skill's file sits next to its SKILL.md: replace `SKILL.md` in the skill's URI with the file's path.",
    resolve: largeResults.read,
    toolBudget: largeResults.budget.tokenBudget,
    finish: (result) => withTurnBudgetNote(result as PiToolResult, turnBudget),
    async render(uri, toolCallId, execSignal) {
      const callSignal = execSignal ?? signal;
      await untilAborted(organization.requireInFlight(turnBudget.runId), callSignal);
      const skillSpace = parseSkillUri(uri)?.spaceId;
      if (skillSpace) {
        const refusal = spaceIdRefusal(organization.spaces, skillSpace);
        if (refusal) {
          return toPiToolResult(refusal, offerScopeOf(READ_RESOURCE_TOOL, { arguments: { uri } }));
        }
        await organization.touch(skillSpace);
      }
      // The file's space is read before the read: a file deleted in between would otherwise be
      // served with its space unrecorded. The platform reads it in its own space when the
      // bearer may enter it and refuses any other as missing, so only a read it served records
      // that space, before its content leaves; a refused one records, and reveals, nothing.
      const fileSpace = isFileUri(uri) ? await organization.fileSpace(uri) : undefined;
      const client = await untilAborted(message.client(), callSignal);
      const result = await client.readResource({ uri }, { signal: callSignal });
      if (fileSpace && organization.spaces.some((space) => space.id === fileSpace)) {
        await organization.touch(fileSpace);
      }
      return {
        ...readableResources(
          result.contents,
          { images: message.fileDelivery.image, pdfInput: message.pdfInput },
          toolCallId,
        ),
        details: { uri },
      };
    },
  });
}
