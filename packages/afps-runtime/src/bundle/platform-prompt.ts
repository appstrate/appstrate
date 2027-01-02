// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Composes what the platform gives the LLM around a bundle's `prompt.md`
 * template: the system prompt (the platform's instructions) and the run's
 * task (its own data, then the template).
 *
 * This is NOT an AFPS contract — callers choose whether to use it.
 * External runners happy with the raw template alone (`renderPrompt`)
 * can skip this helper. The sections it builds (System / Environment /
 * Skills / Integrations / Deliverables / Output Format for the system
 * prompt; Launch / User Input / Files / Checkpoint / Pinned Slots / Memory /
 * Reported History / Message for the task) represent one reasonable convention
 * for an AFPS-style agent; platforms and CLIs may compose it as-is or override
 * specific option fields.
 */

import type { ExecutionContext } from "../types/execution-context.ts";
import { isFileField } from "@appstrate/afps-shared/file-field";
import type { PromptViewUpload } from "./prompt-renderer.ts";
import { bundleSkillFileUri, type BundleSkill, type BundleSkills } from "./bundle-resources.ts";
import { PI_SKILLS_DIR } from "./workspace-layout.ts";
import { promptPart, stateParts, type KnownContext } from "./carried-state.ts";
import { filesPart, type LeftOutFile } from "./files-part.ts";
import { inlineCode } from "./inline-code.ts";
import { messageParts } from "./message-part.ts";
import type { ReportedMessage } from "@appstrate/core/agent-message";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import type { SandboxEgress } from "@appstrate/core/sandbox-egress";
import { jsonText } from "@appstrate/afps-shared/json-text";

const XML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => XML_ENTITIES[ch]!);
}

/**
 * Per-integration catalog entry. The prompt discloses where the
 * integration's `INTEGRATION.md` (AFPS §3.5) sits; the agent reads it on
 * demand (progressive disclosure), so the doc never inflates the prompt.
 */
export interface PlatformPromptIntegration {
  id: string;
  description?: string;
  /** The URI the member's `INTEGRATION.md` is read at, when it ships one. */
  location?: string;
  /** The run has its `api_call` tools and none of its server's: the entry says so. */
  withoutServerTools?: boolean;
}

export interface PlatformPromptSchema {
  properties?: Record<string, unknown>;
  required?: readonly string[];
}

/** Why a declared integration is unavailable, as the agent reads it; every host shares it. */
export const UNAVAILABLE_INTEGRATION_REASONS = {
  unbound: "no connection is bound to this run",
  not_active: "it is switched off",
  no_tools_selected: "this agent selects none of its tools",
  not_found: "its package does not exist",
  not_integration: "the declared package is not an integration",
  invalid_manifest: "its manifest is invalid",
  remote_source_invalid: "its server address is invalid",
  remote_url_unrenderable: "its server address cannot be built from the connection",
  remote_url_blocked: "its server address is blocked",
  local_server_not_runnable: "its local server cannot run",
  no_delivery: "the connection's credentials cannot be delivered",
  bound_set_incomplete: "another connection bound with it failed to start",
  resolve_error: "it failed to start",
} as const;

/** The manual the server of the platform's own tools gives, which names them without a prefix. */
export interface AppstrateManual {
  /** What the agent's tool list prefixes them with. */
  namespace: string;
  instructions: string;
}

export interface PlatformPromptOptions {
  /** Raw prompt template from the bundle's root package (`prompt.md`). */
  template: string;
  /** Run context — flows into checkpoint/memory sections. */
  context: ExecutionContext;

  /** Display name of the running platform. Default: `"Appstrate"`. */
  platformName?: string;
  /** The timeout the run's host enforces, in seconds: stated in the task, as a parent may cut it. */
  timeoutSeconds?: number;
  /**
   * Size cap (MB) of the RAM-backed workspace, when the runner backs it
   * with a tmpfs. Surfaced as the `- **Disk**` bullet so the agent keeps
   * bulky scratch work (dependency installs, clones) off the capped
   * mount. Omit (or pass 0) on backends whose workspace is disk-backed —
   * the bullet then renders nothing rather than stating a wrong limit.
   */
  workspaceTmpfsSizeMb?: number;
  /**
   * Percentage cap of the RAM-backed writable root, including the workspace.
   * Used by microVM backends where all writable paths share one guest-RAM
   * budget. `workspaceTmpfsSizeMb` takes precedence when both are provided.
   */
  workspaceTmpfsSizePercent?: number;
  /**
   * The run's tools execute in the `pi` runner image
   * (`sandbox/runners/pi`, tools installed by its `agent-tools.sh`).
   * Surfaces what that image bakes (the `- **Python**`, `- **PDF tools**`
   * and `- **Shell tools**` bullets). Omit elsewhere (`appstrate run`, a
   * runner in another image): the bullets then render nothing rather than
   * naming tools that may be absent. Read by the form with a sandbox alone,
   * like every fact of a sandbox's machine.
   */
  runsInAgentImage?: boolean;
  /**
   * Effective agent allocation and the backend semantics that make it
   * actionable. Omit when the backend does not enforce or size from it.
   */
  agentResources?: {
    readonly memoryMb: number;
    readonly cpu: number;
    readonly semantics: "limits" | "sizing";
  };
  /** The machine's network ceiling; absent means `open`. */
  sandboxEgress?: SandboxEgress;

  /**
   * Integrations available in this run, rendered as a catalog shaped like
   * `<available_skills>`. Their tools come through MCP
   * `tools/list`; each entry only points at its `INTEGRATION.md`, which the
   * agent reads on demand.
   */
  integrations?: ReadonlyArray<PlatformPromptIntegration>;

  /** Integrations the run starts without, one per id ({@link UNAVAILABLE_INTEGRATION_REASONS}). */
  unavailableIntegrations?: ReadonlyArray<{ id: string; reason: string }>;

  /** Input schema — drives the `## User Input` section. */
  inputSchema?: PlatformPromptSchema;
  /**
   * Output schema — drives the `## Output Format` section. Takes what
   * `readDeclaredOutputSchema` returns: rendered as given when set. The full JSON
   * Schema (as it appears under `manifest.output.schema`) is surfaced in
   * plain text so the LLM sees the constraint in the prompt AND via the
   * `output` tool definition. This belt-and-suspenders is necessary
   * because pi-ai currently sends `strict: false` on tool schemas — the
   * LLM treats tool `required` as a hint, not a decode constraint, so
   * weaker models routinely call `output({})` before the correct shape.
   */
  outputSchema?: Record<string, unknown>;
  /** Uploaded files surfaced in `## Files`. */
  uploads?: ReadonlyArray<PromptViewUpload>;
  /** The text of the run's message, as it was written: empty when the message is files alone. */
  message?: string;
  /** What the application that launched the run says was said before, oldest first. */
  reportedHistory?: readonly ReportedMessage[];

  /**
   * Opt-in `## Deliverables` section (platform runs only): how a file is
   * published. Off by default so the `appstrate run` CLI (no publish target) omits it.
   */
  deliverables?: boolean;

  /** The tool that reads a document by URI. */
  resourceReadTool?: string;

  /**
   * The loop runs in a host process: its workspace is a sandbox it reaches through its tools, or
   * it has none. Absent: the run executes on the user's machine (`appstrate run`).
   */
  hostedWorkspace?: HostedWorkspace;

  /** The bundle's skills: those loaded whole, and those the agent reads when it needs them. */
  skills?: BundleSkills;

  /**
   * In the workspace of the run that launched this one: where its own files are, with a final `/`.
   * The path names the run: only the task states it.
   */
  sharedWorkspaceRoot?: string;

  /** When the run was launched: stated in the task, never in the cached system prompt. */
  launchedAt?: Date;

  /** What launched this run and receives its `output`, or else its last message. */
  launchedBy?: RunLauncher;

  /** It can launch runs: ending a turn while one of them runs waits for it. */
  launchesRuns?: boolean;
  /** Set when the agent holds tools that act on the platform itself. */
  appstrateManual?: AppstrateManual;

  /** It can ask the person a question ({@link ASK_USER_TOOL_NAME}), which ends it. */
  asksQuestions?: boolean;

  /** The names of the tools the application that launched it executes itself. */
  clientTools?: readonly string[];

  /** The conversation this run goes on from: its task states only what that one does not hold. */
  continues?: {
    known: KnownContext;
    /** The prompt is what this turn asks, as an inline run's is, not the agent's own: always given. */
    promptIsRequest?: boolean;
    /** How the run before this one ended, when it did not succeed. */
    previousEnd?: PreviousRunEnd;
    /** The files of its runs this one is not given again. */
    leftOutFiles?: readonly LeftOutFile[];
    /** It ends on the application's results of the calls the run before this one handed over. */
    results?: boolean;
    /** The run before this one asked a question: answered there already, or by this message. */
    question?: "answered" | "in_message";
  };
}

export type PreviousRunEnd = "cancelled" | "failed" | "timeout";

export type HostedWorkspace = "sandbox" | "none";

export type RunLauncher = "run" | "conversation" | "application";

// The context-free-filename vocabulary lives in `@appstrate/core/naming`: three
// prompts in three packages issue that instruction, and `module-chat` cannot
// reach this package. Re-exported here so `@appstrate/afps-runtime/bundle`
// keeps the name its consumers already import.
import { CONTEXT_FREE_FILENAMES_PHRASE } from "@appstrate/core/naming";

export { CONTEXT_FREE_FILENAMES_PHRASE };

/**
 * A run's model input, split the way model APIs and OpenTelemetry GenAI split it
 * (`system` / `instructions`, `gen_ai.system_instructions`): what the platform
 * instructs, and what this run asks.
 */
export interface PlatformPrompt {
  /**
   * The platform's instructions: identity, environment, communication contract,
   * skills and integrations catalogs, deliverables, output format. Stable across
   * the runs of one agent in one setting, so a provider's prompt cache keeps it.
   */
  systemPrompt: string;
  /**
   * The run's first user message: the data of this run (input, files, the state
   * left by previous runs, the message), then the agent's template, strictly last. A run that
   * continues another leaves out what the conversation holds, an agent's own template first.
   */
  task: string;
  /** {@link task} in parts, a blank line between two: what `readKnownContext` reads back. */
  taskParts: readonly string[];
}

const receivesLastMessageAlone = (receiver: string) =>
  `**Your last message, and only that one, goes to ${receiver}.** ` +
  "The user does not see anything you write as plain text — outside a tool call. The platform may " +
  "retain it as a debug execution trace for run operators, but what you write before your " +
  "last message is delivered to no one.\n";

/** What the prompt calls a run's launcher, and what that launcher receives of the run's messages. */
const LAUNCHERS: Record<RunLauncher, { by: string; receives: string }> = {
  run: { by: "another run", receives: receivesLastMessageAlone("the run that launched this one") },
  conversation: {
    by: "a conversation",
    receives: receivesLastMessageAlone(
      "the conversation that launched this run, whose assistant answers the user from it",
    ),
  },
  application: {
    by: "an application",
    receives:
      "**Your last message is your answer to the application that called this agent, which decides " +
      "what its user sees.** The application also receives what you write before it, outside a " +
      "tool call, but does not take it for the answer.\n",
  },
};

/** How a run ends: one that is not told keeps calling tools to say that it is done. */
function renderEnding(
  opts: Pick<PlatformPromptOptions, "outputSchema" | "launchedBy" | "launchesRuns">,
): string {
  const ends = opts.launchesRuns
    ? "**A turn without a tool call ends the run once no run you launched is still running.**"
    : "**A turn without a tool call ends the run.**";
  const last = opts.outputSchema
    ? (opts.launchesRuns ? "Once none is left, and before you end your turn, " : "Before that, ") +
      'deliver the result with `output`, as "Output Format" below says.'
    : opts.launchedBy
      ? "Once the work is done, end your turn with your result as text and no tool call: this run " +
        `was launched by ${LAUNCHERS[opts.launchedBy].by}, and your last message is the result that ` +
        `${opts.launchedBy} receives. Put in it everything that ${opts.launchedBy} needs.`
      : "Once the work is done, end your turn with your result as text and no tool call: your " +
        "last message is the result the user reads.";
  const waiting = opts.launchesRuns
    ? "With nothing else to do while a run you launched is still running, end your turn with one " +
      "short sentence and no tool call: that does not end this run, it is how you wait. A message " +
      "then brings you that run's result, and this run ends with your turn once none is left. " +
      "Never call a tool to wait, or to say that you are waiting or finished."
    : "Never call a tool to say that you are finished.";
  return `${ends} ${last} ${waiting}`;
}

/**
 * Who reads what the agent writes: in a hosted run, whoever launched it the last message (an
 * application all of them), or `output` alone when the agent declares one; in the terminal of
 * `appstrate run`, the user every message.
 */
function renderAudience(
  opts: Pick<
    PlatformPromptOptions,
    "outputSchema" | "launchedBy" | "hostedWorkspace" | "asksQuestions"
  >,
): string[] {
  if (!opts.hostedWorkspace) {
    return [
      "**The user reads every message you write, in the terminal output of this run, and cannot " +
        "reply.** Tell them, as plain text, the findings and errors they need to know.\n",
    ];
  }
  if (!opts.outputSchema) {
    return [
      opts.launchedBy
        ? LAUNCHERS[opts.launchedBy].receives
        : "**Your last message, and only that one, is the answer the user reads.** The platform may " +
          "retain what you write before it, outside a tool call, as a debug execution trace for run " +
          "operators, but it is delivered to no one.\n",
      `Every result, finding${opts.asksQuestions ? "" : ", question"}, or error ` +
        `${opts.launchedBy ? `that ${opts.launchedBy}` : "the user"} needs MUST be in your last message. ` +
        (opts.asksQuestions ? `Ask what you need to know with \`${ASK_USER_TOOL_NAME}\`. ` : "") +
        "What the user must receive from this run itself, such " +
        "as a file, goes through a tool that conveys it.\n",
    ];
  }
  return [
    "Anything you write as plain text — outside a tool call — is **never delivered to the user**. " +
      "The platform may retain it as a debug execution trace for run operators, but it is not a result or user-facing message. " +
      "The user does not see your prose, your reasoning, or any chat-style reply.\n",
    "**The only way to communicate with the user is by calling a tool.** " +
      "Every result, status update, intermediate finding, question, or error you want the user " +
      "to receive MUST go through a tool that conveys it. If you would normally end a turn by " +
      'writing a summary or "here are your results", call the appropriate tool instead. ' +
      "If no available tool can carry a given piece of information, that information cannot reach " +
      "the user — do not assume a final text message will be read.\n",
  ];
}

/** The section holding the manual of the tools that act on the platform itself. */
export const renderAppstrateManual = (
  { namespace, instructions }: AppstrateManual,
  platformName = "Appstrate",
): string =>
  [
    `## Tools of the ${platformName} platform\n`,
    `What follows is the manual of your tools that act on the ${platformName} platform itself. It names them without the prefix your tool list gives them: \`search\` there is ${inlineCode(`${namespace}__search`)} here.\n`,
    `${instructions}\n`,
  ].join("\n");

export function renderPlatformPrompt(opts: PlatformPromptOptions): PlatformPrompt {
  /** The system prompt's sections. */
  const sections: string[] = [];
  /** The task's parts: this run's data, then the template. */
  const taskParts: string[] = [];
  const { context } = opts;
  const input = (context.input as Record<string, unknown>) ?? {};
  const platformName = opts.platformName ?? "Appstrate";

  // ─── Section model ─────────────────────────────────────────
  // Two messages. The system prompt holds what instructs the agent and
  // describes its environment; the task holds what this run brings (input,
  // files, message) and what previous runs left (checkpoint, pinned slots, memories).
  // That state is data the agent works on, written by an agent run, and it
  // changes from one run to the next: in the system prompt it would claim
  // the authority of the platform's instructions and void the provider's
  // cache of the system prompt on every run.
  //
  // The platform prompt owns SECTIONS — headers, intro prose, and data
  // dumps the runtime sources from DB/state. Tool USAGE prose lives in
  // each tool's MCP `description` (surfaced via `tools/list`), never in
  // the prompt.
  //
  // That means the Checkpoint / Pinned Slots / Memory sections (`carried-state.ts`)
  // render their data block when data exists, with no tool-specific footers.
  // If the `pin` tool isn't loaded, no `pin(...)` instructions appear
  // anywhere in the prompt — the absence of the tool from `tools/list`
  // is the gate. Conversely, when the tool ships, its MCP descriptor
  // `description` teaches the LLM how to interact with the data shown
  // in the platform-owned section.

  // --- System identity & environment ---
  sections.push("## System\n");
  sections.push(`You are an AI agent running on the ${platformName} platform.`);
  const workspace = opts.hostedWorkspace;
  if (workspace === "none") {
    sections.push(
      "You execute a specific task through your tools only: you have no file system, shell or network access of your own.\n",
    );
  } else if (workspace === "sandbox") {
    renderRemoteSandboxEnvironment(sections, opts);
  } else {
    renderLocalEnvironment(sections);
  }
  const readTool = (): string => {
    if (!opts.resourceReadTool) {
      throw new Error("renderPlatformPrompt: a document read by URI needs `resourceReadTool`");
    }
    return inlineCode(opts.resourceReadTool);
  };

  // --- Communication contract ---
  // Weaker models default to "here are your results: …" free text, which nobody takes for the
  // result of an agent that declares an `output`: the section says who reads what. It names no
  // tool that may be absent: each tool's description (`tools/list`) teaches its use.
  sections.push("### Communication");
  sections.push(...renderAudience(opts), `${renderEnding(opts)}\n`);
  // Batching. Measured on a reference run: 1.24 tool calls per turn,
  // 84 of 108 turns carrying exactly one, median turn latency 5.3s / p90
  // 24.1s — serialised independent calls, not model thinking, dominate the
  // wall clock. Models default to one call per turn unless told otherwise,
  // and nothing else in the preamble says they may batch. Stays tool-agnostic
  // per the contract above; this text is paid for on every run.
  sections.push(
    "**Batch independent tool calls.** Every turn is a full round trip to the model, so a turn " +
      "carrying one call costs the same as a turn carrying five: when several calls do not depend " +
      "on each other's results, issue them together in the same turn — one turn per question, not " +
      "one turn per file. Only a call whose input comes from a previous call's result has to wait " +
      "for its own turn.\n",
  );

  // Tools are advertised to the model via MCP `tools/list` (name +
  // description + input schema). The prompt deliberately does NOT list
  // them: a partial/stale in-prompt list would contradict the live tool
  // set, and the Communication contract above already states the only
  // platform invariant the model can't infer from `tools/list`.

  if (opts.skills && opts.skills.loaded.length + opts.skills.announced.length > 0) {
    // On the user's machine the skills are files of the workspace, opened with Pi's `read`.
    renderSkills(
      sections,
      opts.skills,
      workspace
        ? {
            attribute: "uri",
            locate: (id) => bundleSkillFileUri(id, "SKILL.md"),
            readTool: readTool(),
            scripts:
              workspace === "sandbox"
                ? ` To run one of a skill's scripts, use its copy in your workspace, under \`${PI_SKILLS_DIR}/\`${opts.sharedWorkspaceRoot ? " in the folder of the files placed for you," : ""} at the path that follows \`skill://\`.`
                : "",
          }
        : {
            attribute: "path",
            locate: (id) => `${PI_SKILLS_DIR}/${id}/SKILL.md`,
            readTool: "`read`",
            scripts:
              " The same replacement gives the path of a script to run. These paths are relative to your workspace.",
          },
    );
  }

  // --- Integrations ---
  // Mirrors the skills catalog above: tools are advertised via MCP `tools/list` under
  // `{ns}__*`, and `<location>` discloses the integration's
  // `INTEGRATION.md` for the agent to read on demand.
  if (opts.integrations && opts.integrations.length > 0) {
    sections.push("### Integrations");
    sections.push(
      "The following integrations are available in this run. Their tools are listed with your other tools, prefixed by the integration's namespace.",
    );
    if (opts.integrations.some((integ) => integ.location)) {
      sections.push(
        `When an integration lists a \`<location>\`, read it with the ${readTool()} tool before your first call to that integration's tools.\n`,
      );
    }
    sections.push("<available_integrations>");
    for (const integ of opts.integrations) {
      sections.push("  <integration>");
      sections.push(`    <name>${escapeXml(integ.id)}</name>`);
      if (integ.description) {
        sections.push(`    <description>${escapeXml(integ.description)}</description>`);
      }
      if (integ.location) {
        sections.push(`    <location>${escapeXml(integ.location)}</location>`);
      }
      if (integ.withoutServerTools) {
        sections.push(
          "    <missing_tools>Only its `api_call` tools work in this run: every other tool is missing. Do the work of a missing one with `api_call` only at an address the task or the API's documentation gives, never a guessed one. Otherwise report the tool as unavailable in this run.</missing_tools>",
        );
      }
      sections.push("  </integration>");
    }
    sections.push("</available_integrations>\n");
  }
  if (opts.appstrateManual) {
    sections.push(renderAppstrateManual(opts.appstrateManual, platformName));
  }
  if (opts.unavailableIntegrations && opts.unavailableIntegrations.length > 0) {
    sections.push("## Unavailable Integrations\n");
    sections.push(
      "The following integrations declared by this agent are not available in this run:\n",
    );
    for (const entry of opts.unavailableIntegrations) {
      sections.push(`- **${entry.id}**: ${entry.reason}`);
    }
    sections.push(
      "\nNever present data or results as coming from these integrations. " +
        "If the task needs them, report them as unavailable in this run.\n",
    );
  }

  // --- Launch ---
  const launch = launchParagraphs(opts);
  if (launch.length > 0) taskParts.push(["## Launch", ...launch].join("\n\n"));

  // --- User input ---
  const declaredProps = opts.inputSchema?.properties ?? {};
  // A schema that declares no field lists none: the values given are then shown as they are.
  const inputProps = Object.keys(declaredProps).length > 0 ? declaredProps : undefined;
  const inputRequired = opts.inputSchema?.required ?? [];
  const nonFileInputEntries = Object.entries(input).filter(([key]) => {
    const prop = inputProps?.[key];
    return prop ? !isFileField(prop) : true;
  });

  // Launched on results or an answer alone, it was given no input to list the fields of.
  const { results, question } = opts.continues ?? {};
  const answersAlone = (results || question) && Object.keys(input).length === 0;
  if (nonFileInputEntries.length > 0 || (inputProps && !answersAlone)) {
    const lines = ["## User Input\n"];
    if (inputProps) {
      for (const [key, prop] of Object.entries(inputProps)) {
        if (isFileField(prop)) continue;
        const req = inputRequired.includes(key) ? "required" : "optional";
        const value = input[key];
        const valueStr = value !== undefined ? ` — ${inlineCode(jsonText(value))}` : "";
        const propRec = (prop as Record<string, unknown>) ?? {};
        const type = propRec.type;
        const description = typeof propRec.description === "string" ? propRec.description : "";
        lines.push(
          `- **${key}** (${String(type ?? "unknown")}, ${req}): ${description}${valueStr}`,
        );
      }
    } else {
      for (const [key, value] of nonFileInputEntries) {
        if (value === undefined) continue;
        lines.push(`- **${key}**: ${jsonText(value)}`);
      }
    }
    taskParts.push(lines.join("\n"));
  }

  // --- Input files ---
  const uploads = opts.uploads ?? [];
  const files = filesPart(
    uploads,
    opts.continues?.leftOutFiles ?? [],
    workspace === "none" && uploads.length > 0 ? readTool() : undefined,
  );
  if (files) taskParts.push(files);

  // --- Checkpoint, pinned slots, memories ---
  taskParts.push(...stateParts(context, opts.continues?.known));

  // --- Reported history, message ---
  taskParts.push(...messageParts(opts.reportedHistory ?? [], opts.message));

  if (!opts.continues || opts.continues.promptIsRequest || newInstructions(opts)) {
    taskParts.push(taskParts.length > 0 ? promptPart(opts.template) : opts.template);
  }

  // --- Deliverables (platform-managed, opt-in) ---
  // Only a run with a workspace has an `./outputs/` to sweep.
  if (opts.deliverables) {
    sections.push("## Deliverables\n");
    sections.push(
      "Publish each file you write yourself for the user (a report, a summary, a data file) " +
        "with the `publish_file` tool, passing its content." +
        (workspace === "none"
          ? ""
          : " A file produced by code (a conversion, a chart, an archive), or one you build over " +
            "several passes, goes under `./outputs/`: everything there is published automatically " +
            "as a downloadable file when " +
            (opts.sharedWorkspaceRoot
              ? "the run that owns this shared workspace ends, not when yours does"
              : "the run ends") +
            ", except hidden files (dotfiles, and anything under a hidden directory).") +
        " Give every deliverable a concise, descriptive, task-specific kebab-case filename in the " +
        "user's language, including enough subject or scope to remain understandable outside " +
        "this run (for example, `analyse-concurrents-restaurants-lyon.md`). Never use " +
        `context-free names such as ${CONTEXT_FREE_FILENAMES_PHRASE}. If the user ` +
        "expects a written report or summary without specifying a format, use markdown with such " +
        "a descriptive filename.\n",
    );
  }

  // --- Output format ---
  // Rendered last in the system prompt, the closest to the task. See the
  // `outputSchema` docstring for why this duplicates the tool-level schema.
  if (opts.outputSchema) {
    sections.push("## Output Format\n");
    sections.push(
      "You MUST call the `output` tool **exactly once**, as your FINAL action, " +
        "with a `data` parameter that satisfies the JSON Schema below. " +
        "Provide ALL required fields in that single call — do not probe " +
        "with `output({})` first, and do not split the payload across " +
        "multiple calls. A successful `output` call ends the run immediately: " +
        "finish all other work before calling it, and do not plan any message " +
        "or step after it.\n",
    );

    const required = Array.isArray(opts.outputSchema.required)
      ? (opts.outputSchema.required as readonly unknown[]).filter(
          (v): v is string => typeof v === "string",
        )
      : [];
    const props = opts.outputSchema.properties;
    if (
      props &&
      typeof props === "object" &&
      !Array.isArray(props) &&
      Object.keys(props).length > 0
    ) {
      sections.push("### Required shape\n");
      for (const [key, prop] of Object.entries(props as Record<string, unknown>)) {
        const propRec = (prop as Record<string, unknown>) ?? {};
        const type = propRec.type;
        const req = required.includes(key) ? "required" : "optional";
        const description =
          typeof propRec.description === "string" ? `: ${propRec.description}` : "";
        sections.push(`- **${key}** (${String(type ?? "unknown")}, ${req})${description}`);
      }
      sections.push("");
    }

    sections.push("### Full JSON Schema\n");
    sections.push("```json");
    sections.push(JSON.stringify(opts.outputSchema, null, 2));
    sections.push("```\n");
  }

  return { systemPrompt: sections.join("\n"), task: taskParts.join("\n\n"), taskParts };
}

/** The conversation a run continues holds a prompt that is no longer the agent's: a draft changed. */
function newInstructions({ continues, template }: PlatformPromptOptions): boolean {
  const held = continues?.known.prompt;
  return held !== undefined && held !== template;
}

const PREVIOUS_RUN_ENDED: Record<PreviousRunEnd, string> = {
  cancelled: "was cancelled",
  failed: "failed",
  timeout: "ran out of time",
};

const QUESTION_ANSWERED: Record<"answered" | "in_message", string> = {
  answered: "your question was answered",
  in_message: "you asked the question this message answers",
};

const ALL = new Intl.ListFormat("en");
const EITHER = new Intl.ListFormat("en", { type: "disjunction" });

/** When the run starts, what it may spend, and, for one that continues another, from where. */
function launchParagraphs(opts: PlatformPromptOptions): string[] {
  const { launchedAt, timeoutSeconds, hostedWorkspace, sharedWorkspaceRoot, continues } = opts;
  const { clientTools = [] } = opts;
  const paragraphs: string[] = [];
  const terms = [
    ...(launchedAt
      ? [`This run was launched at ${launchedAt.toISOString().replace(/\.\d{3}Z$/, "Z")} (UTC).`]
      : []),
    ...(timeoutSeconds
      ? [
          `You have ${timeoutSeconds} seconds to complete this run: work efficiently and output your result promptly.`,
        ]
      : []),
  ];
  if (terms.length > 0) paragraphs.push(terms.join(" "));
  if (sharedWorkspaceRoot && hasPlacedFiles(opts)) {
    paragraphs.push(
      `The files placed for you in the shared workspace are under \`${sharedWorkspaceRoot}\`.`,
    );
  }
  if (clientTools.length > 0) {
    paragraphs.push(
      `Calling ${EITHER.format(clientTools.map(inlineCode))}, provided by the application that launched this run, ` +
        "ends the run: the application executes the call and answers it in the next run.",
    );
  }
  if (continues) {
    const happened = [
      ...(continues.results ? ["the application answered your calls"] : []),
      ...(continues.question ? [QUESTION_ANSWERED[continues.question]] : []),
    ];
    const where = happened.length > 0 ? `, where ${ALL.format(happened)}` : "";
    let follow = ": follow the instructions given there again, with what this message gives.";
    if (continues.promptIsRequest) {
      follow = ": what to do now is at the end of this message.";
    } else if (newInstructions(opts)) {
      follow =
        ", under new instructions: follow those at the end of this message, no longer the earlier ones.";
    } else if (continues.question) {
      follow = ": carry on from there, with what you were answered.";
    } else if (opts.message !== undefined) {
      follow =
        ": the instructions given there still hold, and what you are asked now is at the end of this message.";
    }
    paragraphs.push(
      `This run continues the conversation above${where}${follow} What it does not state again has not changed.`,
    );
    if (continues.previousEnd) {
      paragraphs.push(
        `The previous run ${PREVIOUS_RUN_ENDED[continues.previousEnd]} before it ended: its last actions may be incomplete. ` +
          "Check what they did before you rely on it or do it again.",
      );
    }
    if (hostedWorkspace === "sandbox") {
      paragraphs.push(
        sharedWorkspaceRoot
          ? "What earlier runs of this conversation left in a workspace (drafts, downloads, installed packages) is here only if they worked in this shared one: check before you rely on it."
          : "This run has a new workspace: the drafts, downloads, saved tool results, installed packages and running processes of the earlier runs are gone.",
      );
    }
  }
  return paragraphs;
}

/**
 * The `## System` lines after the identity, for a run on the user's machine
 * (`appstrate run`): the agent's tools act with the user's rights, and only the
 * run's temporary working directory is removed when it ends.
 */
function renderLocalEnvironment(sections: string[]): void {
  sections.push(
    "You execute a specific task directly on the user's machine, with the user's rights. Nothing isolates you from it.\n",
  );
  sections.push("### Environment");
  sections.push(
    "- **User's machine**: your tools reach the user's own files, programs, accounts and network. " +
      "Whatever you change outside your workspace stays changed after the run. " +
      "Do NOT read, modify or delete the user's files beyond the workspace, nor change the system, unless the task asks for it.",
    OPEN_NETWORK_BULLET,
  );
  sections.push(
    "- **Workspace**: your current working directory is a temporary directory made for this run. " +
      "Do your work there. It is deleted when your run ends: do NOT rely on it for persistence.",
  );
  sections.push("");
}

const OPEN_NETWORK_BULLET =
  "- **Network access**: Outbound HTTP/HTTPS is available. " +
  "Use `curl`, `fetch`, or any HTTP client to call public APIs and websites directly.";

/** Whether anything is written for the run in its workspace: its skills, its input files. */
function hasPlacedFiles({ skills, uploads }: PlatformPromptOptions): boolean {
  return [skills?.loaded, skills?.announced, uploads].some((placed) => placed && placed.length > 0);
}

/**
 * The `## System` lines after the identity, for a run whose workspace is a
 * sandbox reached through its tools: the facts of the sandbox's machine
 * (network, the tools the runtime image bakes, disk cap, compute
 * allocation), each rendered only from the option that states it, and what the
 * workspace is and how paths name it.
 */
function renderRemoteSandboxEnvironment(sections: string[], opts: PlatformPromptOptions): void {
  sections.push(
    opts.sharedWorkspaceRoot
      ? "You execute a specific task in an ephemeral workspace that you reach through your tools and share with other runs.\n"
      : "You execute a specific task in an isolated, ephemeral workspace that you reach through your tools.\n",
  );
  sections.push("### Environment");
  const closed = opts.sandboxEgress === "closed";
  sections.push(
    closed
      ? "- **Network access**: none. HTTP, DNS and package registries are refused by the platform's " +
          "policy, not by an outage: do not retry. Reach external data and services through your integration tools."
      : OPEN_NETWORK_BULLET,
  );
  // What the runtime image bakes. Stating the Python libraries stops agents
  // (and weaker models especially) from running speculative `pip install`
  // steps or spiralling on ModuleNotFoundError before trying the import.
  if (opts.runsInAgentImage) {
    sections.push(
      "- **Python**: `python3` is available with common data libraries pre-installed " +
        "(`openpyxl`, `pandas`, `requests`, `pypdf`, `PyPDF2`, `yaml`, `bs4`). Import them directly — no `pip install` needed. " +
        (closed
          ? "Nothing else is installed, and nothing else can be."
          : "Nothing else is installed: for any other package, run `pip install` before the first import " +
            "(it takes a few seconds; the environment is discarded with the workspace)."),
    );
    sections.push(
      "- **PDF tools**: `pdftotext`, `pdfinfo`, `pdftoppm` and `pdfimages` (poppler) are installed. " +
        "Prefer `pdftotext` to extract the text of a PDF.",
    );
    sections.push(
      (closed
        ? "- **Shell tools**: `rg`, `fd`, `jq`, `file`, `zip`, `unzip` and `node` are installed. "
        : "- **Shell tools**: `rg`, `fd`, `jq`, `file`, `zip`, `unzip`, `git`, `curl`, `node`, `npm` and `npx` are installed. ") +
        "`grep`, `sed`, `find` and `date` are the GNU ones. " +
        "Prefer `rg` to search in files and `fd` to find them. A search that failed looks like one " +
        "that found nothing: never discard its errors. " +
        "You are not root: system packages cannot be added during the run.",
    );
  }
  sections.push(
    opts.sharedWorkspaceRoot
      ? "- **Workspace**: your file and terminal tools act on the workspace of the run that launched you; every path is relative to its root. " +
          "That run, and others it launched, may be working in it at the same time and nothing locks a file: write to paths of your own, and change another run's file only when your task says so. " +
          "Your task names the folder of the files placed for you, when there are some. " +
          "What you write stays there after your run ends: hand your work back by naming its paths in your result."
      : "- **Workspace**: your file and terminal tools act on the run's workspace; every path is relative to its root. " +
          "The workspace is destroyed when your run ends: do NOT rely on it for persistence.",
  );
  // Disk bullet. The workspace bullet above invites filesystem
  // use; without the cap next to it, a dependency install can die with ENOSPC
  // mid-run. MB takes precedence if a caller accidentally supplies both
  // backend representations, keeping the output deterministic.
  if (opts.workspaceTmpfsSizeMb) {
    sections.push(
      `- **Disk**: the workspace is a RAM-backed tmpfs capped at ${opts.workspaceTmpfsSizeMb} MB. ` +
        (closed
          ? "Keep bulky scratch work under `/tmp`, "
          : "Keep dependency installs, clones and other bulky scratch work under `/tmp`, ") +
        "outside this workspace cap.",
    );
  } else if (opts.workspaceTmpfsSizePercent) {
    sections.push(
      `- **Disk**: the writable root, including the workspace, is a RAM-backed tmpfs capped at ${opts.workspaceTmpfsSizePercent}% of guest RAM. ` +
        "All writes consume guest RAM shared with everything running in the sandbox. " +
        (closed
          ? "Keep verification artifacts lean."
          : "Keep installations, clones, and verification artifacts lean."),
    );
  }
  if (opts.agentResources?.semantics === "limits") {
    sections.push(
      `- **Compute**: hard sandbox limits: ${opts.agentResources.memoryMb} MiB RAM and ` +
        `${opts.agentResources.cpu} vCPU quota. ` +
        (opts.workspaceTmpfsSizeMb
          ? "The RAM-backed workspace counts toward this sandbox RAM limit. "
          : "") +
        "Exceeding the memory limit can kill a process " +
        `(often exit 137); fit ${closed ? "" : "installations and "}verification work within this budget.`,
    );
  } else if (opts.agentResources?.semantics === "sizing") {
    sections.push(
      `- **Compute**: sandbox sizing budget: ${opts.agentResources.memoryMb} MiB RAM and ` +
        `${opts.agentResources.cpu} vCPU. The microVM adds or shares capacity for the system, ` +
        "so the total visible capacity may be higher; keep your work within this budget.",
    );
  }
  sections.push("");
}

/** How a form of the prompt names a skill's files, and how the agent opens and runs them. */
interface SkillAccess {
  /** The `<skill>` attribute that holds the location of its `SKILL.md`. */
  attribute: "uri" | "path";
  locate: (packageId: string) => string;
  /** The tool that opens a location, as inline code. */
  readTool: string;
  /** How to run a skill's scripts; empty where nothing runs them. */
  scripts: string;
}

function renderSkills(
  sections: string[],
  { loaded, announced }: BundleSkills,
  access: SkillAccess,
): void {
  const { attribute, readTool, scripts } = access;
  sections.push("### Skills");
  if (loaded.length > 0) {
    sections.push(
      "The skills below, each whole in its `<skill>` tag, are your own instructions, already loaded: " +
        "follow each one whenever it applies, without reading it again. " +
        `Read a skill's other files with the ${readTool} tool when you need them: replace \`SKILL.md\` ` +
        `in its \`${attribute}\` with the file's path relative to the skill.${scripts}\n`,
      ...loaded.map((skill) => skillBlock(skill, access)),
    );
  }
  if (announced.length === 0) return;
  sections.push(
    "The following skills provide specialized instructions for specific tasks. When a task matches a skill's description, " +
      `read its \`<location>\` with the ${readTool} tool before acting. ` +
      `The skill's other files are read the same way: replace \`SKILL.md\` in that ${attribute === "uri" ? "URI" : "path"} with the file's path relative to the skill.` +
      `${loaded.length > 0 ? "" : scripts}\n`,
  );
  sections.push("<available_skills>");
  for (const skill of announced) {
    sections.push("  <skill>");
    sections.push(`    <name>${escapeXml(skill.name)}</name>`);
    if (skill.description) {
      sections.push(`    <description>${escapeXml(skill.description)}</description>`);
    }
    sections.push(`    <location>${escapeXml(access.locate(skill.packageId))}</location>`);
    sections.push("  </skill>");
  }
  sections.push("</available_skills>\n");
}

/**
 * A `SKILL.md` as authored, tagged like the chat's (`apps/api/src/services/chat-messages/skills-reading.ts`). Only
 * `<skill>` tags are escaped, so that the text can neither end its block nor open one; escaping it
 * all would corrupt the code it shows.
 */
function skillBlock({ packageId, version, content }: BundleSkill, access: SkillAccess): string {
  const location = escapeXml(access.locate(packageId));
  const body = content.trim().replace(/<(?=\/?skill\b)/gi, "&lt;");
  return `<skill id="${escapeXml(packageId)}" ${access.attribute}="${location}" version="${escapeXml(version)}">\n${body}\n</skill>\n`;
}
