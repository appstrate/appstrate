// SPDX-License-Identifier: Apache-2.0

/** Why a door refuses the message it was given: core's judgement, as this API's errors. */

import {
  AGENT_MESSAGE_MAX_BYTES,
  judgeMessage,
  readAgentMessage,
} from "@appstrate/core/agent-message";
import { asJSONSchemaObject, isFileField, type JSONSchema7 } from "@appstrate/core/form";
import { missingRequiredFields } from "@appstrate/core/input-resolution";
import { ApiError } from "../lib/errors.ts";
import { isInlineShadowPackageId } from "./inline-shadow-package.ts";
import type { RequestedAgent } from "./request-resolution.ts";

const nameOf = ({ id }: RequestedAgent["agent"]): string =>
  isInlineShadowPackageId(id) ? "The inline agent" : `Agent '${id}'`;

const named = (fields: readonly string[]): string => fields.map((name) => `\`${name}\``).join(", ");

const inputSchemaOf = ({ agent }: RequestedAgent) =>
  asJSONSchemaObject(agent.manifest.input?.schema ?? { type: "object", properties: {} });

function openFields(requested: RequestedAgent, kept: (field: JSONSchema7) => boolean): string[] {
  const closed = [...(requested.settings?.locked ?? []), ...Object.keys(requested.injected ?? {})];
  return Object.entries(inputSchemaOf(requested).properties ?? {}).flatMap(([name, field]) =>
    kept(field) && !closed.includes(name) ? [name] : [],
  );
}

export function messageRefusal(
  requested: RequestedAgent,
  said: Omit<Parameters<typeof judgeMessage>[0], "declaration">,
): ApiError | null {
  const declaration = readAgentMessage(requested.agent.manifest);
  const agent = nameOf(requested.agent);
  switch (judgeMessage({ ...said, declaration })) {
    case null:
      return null;
    case "agent_takes_no_message": {
      const fields = openFields(requested, () => true);
      return new ApiError({
        status: 400,
        code: "agent_takes_no_message",
        title: "Agent Takes No Message",
        detail:
          `${agent} takes no message. ` +
          (fields.length > 0
            ? `It is launched by its parameters, sent in \`input\`: ${named(fields)}.`
            : "It is launched with nothing: it has no parameter to send either."),
        param: "message",
      });
    }
    case "agent_takes_no_attachment": {
      const fields = openFields(requested, isFileField);
      return new ApiError({
        status: 400,
        code: "agent_takes_no_attachment",
        title: "Agent Takes No Attachment",
        detail:
          `${agent} takes a text only, without files. ` +
          (fields.length > 0
            ? `The files it takes are sent in \`input\`: ${named(fields)}.`
            : "Send the message without `files`."),
        param: "message.files",
      });
    }
    case "message_required":
      return new ApiError({
        status: 400,
        code: "message_required",
        title: "Message Required",
        detail:
          `${agent} needs a message to start: send \`message\`, with ` +
          (declaration?.attachments ? "a `text`, `files` or both." : "a `text`."),
        param: "message",
      });
    case "message_too_large":
      return new ApiError({
        status: 400,
        code: "message_too_large",
        title: "Message Too Large",
        detail:
          `${agent} takes a text of ${AGENT_MESSAGE_MAX_BYTES} bytes at most in UTF-8, ` +
          "the history reported with it included.",
        param: "message",
      });
  }
}

/**
 * The refusal of a message to an agent that cannot start on it: a required parameter has no value that
 * this launch could give. One the caller can still send is refused with the rest of the parameters.
 */
export function parametersRefusal(
  requested: RequestedAgent,
  { sendsParameters }: { sendsParameters: boolean },
): ApiError | null {
  const { values = {}, locked: locked_fields = [] } = requested.settings ?? {};
  const { open, locked } = missingRequiredFields({
    schema: inputSchemaOf(requested),
    locked_fields,
    in_force: { values, sources: {} },
  });
  const causes = [
    ...(locked.length > 0 ? [`${named(locked)}, locked with no value in this space`] : []),
    ...(open.length > 0 && !sendsParameters
      ? [
          `${named(open)}, with no default value, which only a launch that takes parameters can give ` +
            "(`input` of `POST /api/agents/{scope}/{name}/run`)",
        ]
      : []),
  ];
  if (causes.length === 0) return null;
  return new ApiError({
    status: 400,
    code: "agent_requires_parameters",
    title: "Agent Requires Parameters",
    detail: `${nameOf(requested.agent)} cannot start on a message alone. It requires ${causes.join("; and ")}.`,
    param: "input",
  });
}
