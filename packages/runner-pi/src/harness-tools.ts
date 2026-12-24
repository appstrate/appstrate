// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Harness tools — the tools {@link PiRunner} itself offers the model, as
 * Pi extensions: `output` ({@link buildOutputExtension}), registered when the
 * agent declares an `output.schema`, `publish_file`
 * ({@link buildPublishFileExtension}), registered around an injected
 * uploader, and the calling application's own tools
 * ({@link buildClientToolsExtension}), which run nothing here.
 *
 * Delivery: the runner passes each extension an `emit` function that records
 * the call's step (`output`, `file_published`) in the run's transcript; a
 * successful call awaits it before returning, so the step is settled before
 * the run can finalize. A refused call throws (Pi's tool-error signal, see
 * `pi-tool-result.ts`) and emits nothing, so the `output` early stop never
 * fires on it.
 */

import { asJSONSchemaObject } from "@appstrate/core/form";
import { getErrorMessage } from "@appstrate/core/errors";
import { compileCached } from "@appstrate/core/schema-validation";
import type { ClientTool } from "@appstrate/core/client-tools";
import type { StartRunFile } from "@appstrate/core/start-run-client";
import { unsafeSchema, type ExtensionAPI, type ExtensionFactory } from "./pi-sdk.ts";
import type { PiToolResult } from "./pi-tool-result.ts";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import type { TranscriptStepEntry } from "./transcript/driver.ts";

/** Name of the `output` tool. */
export const OUTPUT_TOOL_NAME = "output";

/** Records the step of a successful harness tool call. */
type Emit = (step: TranscriptStepEntry) => Promise<void>;

interface HarnessTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * Returns the step to record and the reply text; throws to refuse the call. `signal` is the
   * call's own: it aborts when the session stops.
   */
  call: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ step: TranscriptStepEntry; reply: string }>;
}

function harnessToolExtension(tool: HarnessTool, emit: Emit): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: unsafeSchema<Record<string, unknown>>(tool.inputSchema),
      async execute(_toolCallId, params, signal): Promise<PiToolResult> {
        const { step, reply } = await tool.call((params ?? {}) as Record<string, unknown>, signal);
        await emit(step);
        return { content: [{ type: "text", text: reply }], details: undefined };
      },
    });
  };
}

type Validator = ReturnType<typeof compileCached>;

/** The validator of `schema`, or its compile error's message. */
function validatorOf(schema: Record<string, unknown>): Validator | string {
  try {
    return compileCached(asJSONSchemaObject(schema));
  } catch (err) {
    return getErrorMessage(err);
  }
}

/** What the last value given to `validate` broke, a line each. */
const violationsOf = (validate: Validator): string =>
  (validate.errors ?? []).map((e) => `  - ${e.instancePath || "/"} ${e.message}`).join("\n");

/**
 * Build the `output` Pi extension for an agent that declares `outputSchema`:
 * the schema becomes the `data` argument schema (the model sees it in the tool
 * definition), every call is validated against it, and a valid call records
 * the `output` step `{ output }`. The agent must call it exactly once.
 * `refusal`, when given, is asked first: the text it answers refuses the call.
 */
export function buildOutputExtension(
  outputSchema: Record<string, unknown>,
  emit: Emit,
  refusal?: () => Promise<string | undefined>,
): ExtensionFactory {
  // Compiled through the ONE shared Ajv2020 instance and its cache
  // (`@appstrate/core/schema-validation`), the instance the server's
  // `validateOutput` uses on the same `output.schema`: the tool and the
  // finalize give the same verdict (2020-12 keywords, formats).
  //
  // A schema that cannot compile refuses every call: the server's
  // `compileCached` throws on it too, so refusing here changes the failure's
  // timing and legibility, not the run's outcome. `validate` is the validator,
  // or the compile error's message.
  const validate = validatorOf(outputSchema);
  const dataSchema: Record<string, unknown> = {
    ...outputSchema,
    description:
      typeof outputSchema.description === "string"
        ? outputSchema.description
        : "JSON object to return as the run output",
  };
  return harnessToolExtension(
    {
      name: OUTPUT_TOOL_NAME,
      description:
        "Call exactly once, as your final action, with the complete output object that " +
        "satisfies the declared schema (all required fields must be provided). A successful " +
        "call ends the run immediately — do all other work first." +
        (refusal ? " It is refused while a run launched from this run is still running." : ""),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: { data: dataSchema },
      },
      call: async ({ data }) => {
        const refused = await refusal?.();
        if (refused) throw new Error(refused);
        if (typeof validate === "string") {
          throw new Error(
            `This agent's declared output schema cannot be compiled: ${validate}\n\n` +
              "No output can be recorded until the manifest's `output.schema` is a valid " +
              "JSON Schema 2020-12 document. This is not something the run can work around.",
          );
        }
        if (!validate(data)) {
          throw new Error(
            `Output validation failed:\n${violationsOf(validate)}\n\n` +
              `Please call output() again with all required fields correctly typed.`,
          );
        }
        return {
          step: transcriptStep("output", "info", { output: data }),
          reply: "Output recorded",
        };
      },
    },
    emit,
  );
}

/**
 * Build the Pi extension of the calling application's tools, in the order given. A call that
 * succeeds is handed over: the driver, which knows it by its stamp, records no response and stops
 * the loop. `refusal`, when given, is asked first: the text it answers refuses the call.
 */
export function buildClientToolsExtension(
  tools: readonly ClientTool[],
  refusal?: (tool: string) => Promise<string | undefined>,
): ExtensionFactory {
  return (pi) => {
    for (const { name, description, parameters } of tools) {
      const validate = validatorOf(parameters);
      pi.registerTool({
        name,
        label: name,
        description: description || name,
        parameters: unsafeSchema<Record<string, unknown>>(parameters),
        // The runner activates them, after every tool of the agent's.
        defaultActive: false,
        // Pi coerces what it validates ("5" for a number), and the application is given the
        // arguments as the model wrote them: they must hold as they are.
        prepareArguments: (args) => {
          if (typeof validate === "string") {
            throw new Error(`The parameters of \`${name}\` cannot be compiled: ${validate}`);
          }
          const checked = structuredClone(args);
          if (!validate(checked)) {
            throw new Error(
              `Validation failed for tool "${name}":\n${violationsOf(validate)}\n\n` +
                "Call it again with arguments its schema accepts.",
            );
          }
          if (!Bun.deepEquals(checked, args)) {
            throw new Error(
              `Validation failed for tool "${name}": a value is not of the type its schema ` +
                "declares (a number written as text, for example). Call it again with exact types.",
            );
          }
          return args as Record<string, unknown>;
        },
        async execute(): Promise<PiToolResult> {
          const refused = await refusal?.(name);
          if (refused) throw new Error(refused);
          return {
            content: [{ type: "text", text: "Handed over to the application." }],
            details: undefined,
          };
        },
      });
    }
  };
}

/**
 * Durable file metadata returned by a successful upload. Extends the
 * {@link StartRunFile} projection (`{ id, uri, name, mime, size }` — the
 * shape the start_run tool result embeds) with upload integrity.
 */
export interface PublishedFile extends StartRunFile {
  sha256: string;
}

/**
 * The `file_published` step of a stored file. Single builder shared by every
 * producer — the `publish_file` tool ({@link buildPublishFileExtension}) and the
 * end-of-run `outputs/` sweep — so the step's keys are defined once.
 */
export function filePublishedStep(file: PublishedFile): TranscriptStepEntry {
  return transcriptStep("file_published", "info", {
    file_id: file.id,
    uri: file.uri,
    name: file.name,
    mime: file.mime,
    size: file.size,
    sha256: file.sha256,
  });
}

/** Largest `content` `publish_file` takes, in UTF-8 bytes. */
export const PUBLISH_FILE_CONTENT_MAX_BYTES = 1024 * 1024;

/** Stores a file of the run on the platform. Once `signal` aborts, it stops reading and storing. */
export interface FileUploader {
  /** Text the model wrote, stored under `name`, which gives its media type. */
  content(text: string, name: string, signal?: AbortSignal): Promise<PublishedFile>;
  /** A file of the run's workspace; absent when the run has none. */
  path?(path: string, name?: string, signal?: AbortSignal): Promise<PublishedFile>;
  /** The workspace is another run's: `outputs/` is published at that run's end, not at this one's. */
  sharedWorkspace?: true;
}

const NAME_DESCRIPTION =
  "The file's name, in kebab-case, whose extension gives its media type (for example " +
  "`analyse-concurrents-restaurants-lyon.md`).";

/**
 * The `publish_file` tool. Its source is `content` + `name` or a workspace `path`, exactly one:
 * no schema states that to every provider, so the call checks it.
 */
export function buildPublishFileExtension(uploader: FileUploader, emit: Emit): ExtensionFactory {
  const readsWorkspace = uploader.path !== undefined;
  return harnessToolExtension(
    {
      name: "publish_file",
      description:
        "Publish a file as a durable file attached to this run, right now: the file appears " +
        "while the run is still going and the call returns its stable `appfile://` URI. Pass " +
        "`content` and `name` for a file you write yourself (a report, a CSV, source code: any " +
        `UTF-8 text, at most ${PUBLISH_FILE_CONTENT_MAX_BYTES / (1024 * 1024)} MiB).` +
        (readsWorkspace
          ? " Pass `path` instead for a file of your workspace (an HTML report, a PDF, an " +
            "image, an archive: anything on disk). " +
            (uploader.sharedWorkspace
              ? "Files written under `./outputs/` are published at the end of the run that owns " +
                "this shared workspace, not of yours."
              : "Files written under `./outputs/` are published automatically at the end of the " +
                "run, which is enough for a plain end-of-run deliverable, but that happens after " +
                "you are done: you never get their URIs.")
          : "") +
        " Publishing the same name again adds another file; it does not replace the first.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        ...(readsWorkspace ? {} : { required: ["content", "name"] }),
        properties: {
          ...(readsWorkspace
            ? {
                path: {
                  type: "string",
                  description:
                    "A file of your workspace, relative to its root. Exclusive with `content`.",
                },
              }
            : {}),
          content: {
            type: "string",
            description:
              "The file's text." + (readsWorkspace ? " Exclusive with `path`; needs `name`." : ""),
          },
          name: {
            type: "string",
            description:
              NAME_DESCRIPTION +
              (readsWorkspace
                ? " Required with `content`; with `path`, the file's own name by default."
                : ""),
          },
        },
      },
      // Only the declared arguments are read; any other key is ignored.
      call: async ({ path, content, name }, signal) => {
        const named = typeof name === "string" && name.length > 0 ? name : undefined;
        const hasPath = readsWorkspace && path !== undefined;
        if (hasPath === (content !== undefined)) {
          throw new Error(
            readsWorkspace
              ? "publish_file takes exactly one of `path` and `content`."
              : "publish_file requires `content`.",
          );
        }
        let file: PublishedFile;
        if (hasPath) {
          if (typeof path !== "string" || path.length === 0) {
            throw new Error("publish_file requires a non-empty `path`.");
          }
          try {
            file = await uploader.path!(path, named, signal);
          } catch (err) {
            throw new Error(`Failed to publish '${path}': ${getErrorMessage(err)}`, { cause: err });
          }
        } else {
          if (typeof content !== "string") throw new Error("`content` must be a string.");
          if (!named) throw new Error("publish_file requires a non-empty `name` with `content`.");
          const bytes = new TextEncoder().encode(content).byteLength;
          if (bytes > PUBLISH_FILE_CONTENT_MAX_BYTES) {
            throw new Error(
              `\`content\` is ${bytes} bytes, over the ${PUBLISH_FILE_CONTENT_MAX_BYTES}-byte cap: ` +
                (readsWorkspace
                  ? "write the file in your workspace and publish it by `path`."
                  : "publish a shorter file, or split it in several."),
            );
          }
          try {
            file = await uploader.content(content, named, signal);
          } catch (err) {
            throw new Error(`Failed to publish '${named}': ${getErrorMessage(err)}`, {
              cause: err,
            });
          }
        }
        return { step: filePublishedStep(file), reply: `Published ${file.name} → ${file.uri}` };
      },
    },
    emit,
  );
}
