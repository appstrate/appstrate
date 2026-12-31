// SPDX-License-Identifier: Apache-2.0

/** Why a launch is refused for what it says, or leaves unsaid: core's judgement, as this API's errors. */

import {
  AGENT_MESSAGE_MAX_BYTES,
  REPORTED_MESSAGE_WEIGHT,
  isBlankMessage,
  judgeMessage,
  readAgentMessage,
} from "@appstrate/core/agent-message";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import { asJSONSchemaObject, isFileField, type JSONSchema7 } from "@appstrate/core/form";
import { missingRequiredFields } from "@appstrate/core/input-resolution";
import { ApiError } from "../lib/errors.ts";
import { presentOrUndefined } from "../lib/launch-schemas.ts";
import { isInlineShadowPackageId } from "./inline-shadow-package.ts";
import type { RequestedAgent } from "./request-resolution.ts";

const nameOf = ({ id }: RequestedAgent["agent"]): string =>
  isInlineShadowPackageId(id) ? "The inline agent" : `Agent '${id}'`;

const named = (fields: readonly string[]): string => fields.map((name) => `\`${name}\``).join(", ");

const inputSchemaOf = ({ agent }: RequestedAgent) =>
  asJSONSchemaObject(agent.manifest.input?.schema ?? { type: "object", properties: {} });

function openFields(requested: RequestedAgent, kept: (field: JSONSchema7) => boolean): string[] {
  const locked = requested.settings?.locked ?? [];
  return Object.entries(inputSchemaOf(requested).properties ?? {}).flatMap(([name, field]) =>
    kept(field) && !locked.includes(name) ? [name] : [],
  );
}

/** A door that takes no file, or no parameter, says so: no refusal then asks its caller for one. */
export interface DoorLimits {
  sendsFiles?: boolean | undefined;
  sendsParameters?: boolean | undefined;
}

interface Said extends DoorLimits, Omit<Parameters<typeof judgeMessage>[0], "declaration"> {
  input?: Record<string, unknown> | undefined;
  /** It goes on with a run, whose files the agent is given back. */
  continuesRun: boolean;
}

/**
 * Why an agent cannot be given what a launch says, if it cannot. One that takes no message is not
 * started by a door that sends nothing else, even a blank one. A required parameter without a value
 * is refused here when this launch could not give it: one its caller can still send is refused with
 * the rest of the parameters.
 */
export function messageRefusal(
  requested: RequestedAgent,
  { input, continuesRun, sendsFiles = true, sendsParameters = true, ...said }: Said,
): ApiError | null {
  const declaration = readAgentMessage(requested.agent.manifest);
  const agent = nameOf(requested.agent);
  const takesNothing = !declaration && !sendsParameters && said.newRequest;
  switch (takesNothing ? "agent_takes_no_message" : judgeMessage({ ...said, declaration })) {
    case null:
      if (!said.newRequest) {
        return presentOrUndefined(input) ? answerTakesNoParameters(requested) : null;
      }
      return said.message && !isBlankMessage(said.message)
        ? parametersRefusal(requested, { continuesRun, sendsParameters })
        : null;
    case "agent_takes_no_message": {
      // Refused for the history alone: the caller did send the parameters.
      const onlyHistory = !takesNothing && isBlankMessage(said.message ?? {});
      return new ApiError({
        status: 400,
        code: "agent_takes_no_message",
        title: "Agent Takes No Message",
        detail: onlyHistory
          ? `${agent} takes no message, nor the earlier ones sent before its parameters: send the JSON object alone.`
          : `${agent} takes no message. ${withoutMessage(requested, said.newRequest)}`,
        param: "message",
      });
    }
    case "agent_takes_no_attachment": {
      const fields = said.newRequest ? openFields(requested, isFileField) : [];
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
          `${agent} needs a message to start, with ` +
          (declaration?.attachments && sendsFiles ? "a text, files or both." : "a text."),
        param: "message",
      });
    case "message_too_large":
      return new ApiError({
        status: 400,
        code: "message_too_large",
        title: "Message Too Large",
        detail:
          `${agent} takes a text of ${AGENT_MESSAGE_MAX_BYTES} bytes at most in UTF-8, the history ` +
          "reported with it included, where each message counts " +
          `${REPORTED_MESSAGE_WEIGHT} bytes beside its text.`,
        param: "message",
      });
  }
}

function withoutMessage(requested: RequestedAgent, newRequest: boolean): string {
  if (!newRequest) {
    return "Answer it by a reply alone (`POST /api/runs/{id}/answer`), or by the outputs of its calls.";
  }
  const fields = openFields(requested, () => true);
  return fields.length > 0
    ? `It is launched by its parameters, sent in \`input\` as a JSON object: ${named(fields)}.`
    : "It has no parameter to send either: launch it with `{}` as `input`.";
}

function parametersRefusal(
  requested: RequestedAgent,
  { continuesRun, sendsParameters }: { continuesRun: boolean; sendsParameters: boolean },
): ApiError | null {
  const { values = {}, locked: locked_fields = [] } = requested.settings ?? {};
  const { open, locked } = missingRequiredFields(
    { schema: inputSchemaOf(requested), locked_fields, in_force: { values, sources: {} } },
    { continuesRun },
  );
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

export function answerRequired({ agent }: RequestedAgent, runId: string): ApiError {
  return new ApiError({
    status: 400,
    code: "answer_required",
    title: "Answer Required",
    detail:
      `${nameOf(agent)} waits for the answer to the question of run '${runId}': send a reply (` +
      '`POST /api/runs/{id}/answer`, `start_run` with `kind: "answer"`, or the output of its ' +
      `\`${ASK_USER_TOOL_NAME}\` call)${readAgentMessage(agent.manifest) ? ", or a message" : ""}.`,
    param: "message",
  });
}

function answerTakesNoParameters({ agent }: RequestedAgent): ApiError {
  return new ApiError({
    status: 400,
    code: "answer_takes_no_parameters",
    title: "Answer Takes No Parameters",
    detail:
      `${nameOf(agent)} goes on, once answered, with the parameters of the request it is answered ` +
      "about: send the answer without `input`. To change one, send a new request after it.",
    param: "input",
  });
}
