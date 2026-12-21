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
 * prompt; Launch / User Input / Files / Checkpoint / Pinned Slots / Memory for the
 * task) represent one reasonable convention for an AFPS-style agent;
 * platforms and CLIs may compose it as-is or override specific option fields.
 */

import type { ExecutionContext } from "../types/execution-context.ts";
import { isFileField } from "@appstrate/afps-shared/file-field";
import type { PromptViewUpload } from "./prompt-renderer.ts";
import type { BundleSkill } from "./bundle-resources.ts";
import { PI_SKILLS_DIR } from "./workspace-layout.ts";
import type { SandboxEgress } from "@appstrate/core/sandbox-egress";
import { jsonText } from "@appstrate/afps-shared/json-text";

/**
 * CommonMark inline code span: the fence is one backtick longer than the
 * longest run inside the text, padded with spaces when the text starts or
 * ends with a backtick so the fence cannot merge with it.
 */
function inlineCode(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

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

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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

export interface PlatformPromptOptions {
  /** Raw prompt template from the bundle's root package (`prompt.md`). */
  template: string;
  /** Run context — flows into checkpoint/memory sections. */
  context: ExecutionContext;

  /** Display name of the running platform. Default: `"Appstrate"`. */
  platformName?: string;
  /** Run timeout in seconds — surfaced in the `## System` section. */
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
   * naming tools that may be absent.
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
   * the runner's own `<available_skills>`. Their tools come through MCP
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

  /**
   * Opt-in `## Deliverables` section (platform runs only): a file the agent
   * writes itself is published with `publish_file` and its content; with a
   * workspace, a file produced by code goes under `./outputs/`, which the
   * platform sweeps and publishes at finalize. Off by default so the
   * `appstrate run` CLI (no publish target) omits it.
   */
  deliverables?: boolean;

  /**
   * The tool that reads a document by URI: an integration's `INTEGRATION.md`
   * (`integration://…`) and, in a {@link hosted} loop, a skill's files
   * (`skill://…`) and, without a sandbox, the run's input files.
   */
  resourceReadTool?: string;

  /**
   * The loop runs in a host process, outside any workspace of its own: no runner announces the
   * skills, so the prompt lists `skills` itself, read by URI with {@link resourceReadTool}.
   * `workspace: "sandbox"`: its workspace is a sandbox it reaches through its tools, whose machine
   * the prompt describes and where a skill's scripts run from `.pi/skills/`. `workspace: "none"`:
   * the run has no sandbox, only its tools. Absent: the loop runs in its own workspace
   * (`appstrate run`), where the runner announces the skills.
   */
  hosted?: {
    workspace: HostedWorkspace;
    skills: ReadonlyArray<BundleSkill>;
  };

  /**
   * The sandbox's workspace is the one of the run that launched this run: the directory of it, with
   * its final `/`, where the platform places this run's skills. Absent: the workspace is its own.
   */
  sharedWorkspaceRoot?: string;

  /** When the run was launched: stated in the task, never in the cached system prompt. */
  launchedAt?: Date;
}

/** Where the tools of a {@link PlatformPromptOptions.hosted} loop act. */
export type HostedWorkspace = "sandbox" | "none";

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
   * left by previous runs), then the agent's template, strictly last.
   */
  task: string;
}

export function renderPlatformPrompt(opts: PlatformPromptOptions): PlatformPrompt {
  /** The system prompt's sections. */
  const sections: string[] = [];
  /** The task's sections, before the template: this run's data. */
  const taskSections: string[] = [];
  const { context } = opts;
  const input = (context.input as Record<string, unknown>) ?? {};
  const platformName = opts.platformName ?? "Appstrate";

  // ─── Section model ─────────────────────────────────────────
  // Two messages. The system prompt holds what instructs the agent and
  // describes its environment; the task holds what this run brings (input,
  // files) and what previous runs left (checkpoint, pinned slots, memories).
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
  // That means the Checkpoint / Pinned Slots / Memory sections render
  // their data block when data exists, with no tool-specific footers.
  // If the `pin` tool isn't loaded, no `pin(...)` instructions appear
  // anywhere in the prompt — the absence of the tool from `tools/list`
  // is the gate. Conversely, when the tool ships, its MCP descriptor
  // `description` teaches the LLM how to interact with the data shown
  // in the platform-owned section.

  // --- System identity & environment ---
  sections.push("## System\n");
  sections.push(`You are an AI agent running on the ${platformName} platform.`);
  const workspace = opts.hosted?.workspace;
  if (workspace === "none") {
    renderNoSandboxEnvironment(sections, opts);
  } else if (workspace === "sandbox") {
    renderRemoteSandboxEnvironment(sections, opts);
  } else {
    renderSandboxEnvironment(sections, opts);
  }
  /** The tool a document read by URI is read with, as the prompt names it. */
  const readTool = (): string => {
    if (!opts.resourceReadTool) {
      throw new Error("renderPlatformPrompt: a document read by URI needs `resourceReadTool`");
    }
    return inlineCode(opts.resourceReadTool);
  };

  // --- Communication contract ---
  // The platform parses ONLY the typed events your tools emit. Plain
  // assistant text (prose, reasoning, chat-style replies) is never delivered
  // to the user as a result — it is retained only as a debug execution trace.
  // Weaker models
  // default to "here are your results: …" free text, which silently
  // reaches no one. State the invariant explicitly so every result,
  // status update, question, or error is routed through a tool call.
  // Kept tool-agnostic (no opt-in tool names) per the section
  // contract — which tool to use is taught by each tool's MCP descriptor
  // `description` (surfaced via `tools/list`), not the prompt.
  sections.push("### Communication");
  sections.push(
    "Anything you write as plain text — outside a tool call — is **never delivered to the user**. " +
      "The platform may retain it as a debug execution trace for run operators, but it is not a result or user-facing message. " +
      "The user does not see your prose, your reasoning, or any chat-style reply.\n",
  );
  sections.push(
    "**The only way to communicate with the user is by calling a tool.** " +
      "Every result, status update, intermediate finding, question, or error you want the user " +
      "to receive MUST go through a tool that conveys it. If you would normally end a turn by " +
      'writing a summary or "here are your results", call the appropriate tool instead. ' +
      "If no available tool can carry a given piece of information, that information cannot reach " +
      "the user — do not assume a final text message will be read.\n",
  );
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
  // platform invariant the model can't infer from `tools/list`. A loop in its
  // own workspace has its skills announced by Pi (`<available_skills>`, from
  // each SKILL.md frontmatter); a hosted loop has no skills directory for Pi
  // to read, so the prompt lists them, in Pi's own shape, by URI.

  // --- Skills ---
  if (opts.hosted && opts.hosted.skills.length > 0) {
    sections.push("### Skills");
    sections.push(
      "The following skills provide specialized instructions for specific tasks. When a task matches a skill's description, " +
        `read its \`<location>\` with the ${readTool()} tool before acting. ` +
        "The skill's other files are read the same way: replace `SKILL.md` in that URI with the file's path relative to the skill." +
        (workspace === "sandbox"
          ? ` To run one of a skill's scripts, use its copy in your workspace, under \`${opts.sharedWorkspaceRoot ?? ""}${PI_SKILLS_DIR}/\` at the path that follows \`skill://\`.`
          : "") +
        "\n",
    );
    sections.push("<available_skills>");
    for (const skill of opts.hosted.skills) {
      sections.push("  <skill>");
      sections.push(`    <name>${escapeXml(skill.name)}</name>`);
      if (skill.description) {
        sections.push(`    <description>${escapeXml(skill.description)}</description>`);
      }
      sections.push(`    <location>${escapeXml(skill.location)}</location>`);
      sections.push("  </skill>");
    }
    sections.push("</available_skills>\n");
  }

  // --- Integrations ---
  // The runner has no catalog of its own for these, so this one mirrors
  // Pi's skills catalog: tools are advertised via MCP `tools/list` under
  // `{ns}__*`, and `<location>` is the URI of the integration's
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
      sections.push("  </integration>");
    }
    sections.push("</available_integrations>\n");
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
  // The run's own instant, in the task: in the system prompt it would void its cache on every run.
  if (opts.launchedAt) {
    taskSections.push("## Launch\n");
    taskSections.push(
      `This run was launched at ${opts.launchedAt.toISOString().replace(/\.\d{3}Z$/, "Z")} (UTC).\n`,
    );
  }

  // --- User input ---
  const inputProps = opts.inputSchema?.properties;
  const inputRequired = opts.inputSchema?.required ?? [];
  const nonFileInputEntries = Object.entries(input).filter(([key]) => {
    const prop = inputProps?.[key];
    return prop ? !isFileField(prop) : true;
  });

  if (nonFileInputEntries.length > 0 || (inputProps && Object.keys(inputProps).length > 0)) {
    taskSections.push("## User Input\n");
    if (inputProps) {
      for (const [key, prop] of Object.entries(inputProps)) {
        if (isFileField(prop)) continue;
        const req = inputRequired.includes(key) ? "required" : "optional";
        const value = input[key];
        const valueStr = value !== undefined ? ` — ${inlineCode(jsonText(value))}` : "";
        const propRec = (prop as Record<string, unknown>) ?? {};
        const type = propRec.type;
        const description = typeof propRec.description === "string" ? propRec.description : "";
        taskSections.push(
          `- **${key}** (${String(type ?? "unknown")}, ${req}): ${description}${valueStr}`,
        );
      }
    } else {
      for (const [key, value] of nonFileInputEntries) {
        if (value === undefined) continue;
        taskSections.push(`- **${key}**: ${jsonText(value)}`);
      }
    }
    taskSections.push("");
  }

  // --- Input files ---
  // Neutral wording on purpose: a file reaching a run is not necessarily an
  // upload from a human — it can be a sibling run's deliverable mounted by
  // reference (`context_files`). Saying "uploaded" would be wrong there.
  if (opts.uploads && opts.uploads.length > 0) {
    taskSections.push("## Files\n");
    taskSections.push(
      workspace === "none"
        ? `The following files came with the run; read one with the ${readTool()} tool, by its URI:\n`
        : workspace === "sandbox"
          ? "The following files are in your workspace:\n"
          : "The following files are available on the local filesystem:\n",
    );
    for (const file of opts.uploads) {
      const where = file.unreadable ? "not readable without a sandbox" : `→ \`${file.path}\``;
      taskSections.push(
        `- **${file.name}** (${file.type || "unknown"}, ${formatFileSize(file.size)}) ${where}`,
      );
    }
    taskSections.push(
      workspace === "none"
        ? ""
        : workspace === "sandbox"
          ? "\nPaths are relative to the workspace root.\n"
          : "\nRead the files directly from the filesystem (paths are relative to cwd).\n",
    );
  }

  // --- Checkpoint ---
  // Data-only section: renders the snapshot from the prior run when one
  // exists. How to update it (or whether the agent can at all) is
  // determined by which tools are loaded — the relevant tool's MCP
  // descriptor `description` (e.g. `pin`, surfaced via `tools/list`)
  // carries the call instructions. With no such tool the snapshot is
  // implicit read-only carry-over.
  if (context.checkpoint !== undefined && context.checkpoint !== null) {
    taskSections.push("## Checkpoint\n");
    taskSections.push(
      "This agent supports stateful operation across runs. " +
        "Your most recent run left the following checkpoint:\n",
    );
    taskSections.push("```json");
    taskSections.push(JSON.stringify(context.checkpoint, null, 2));
    taskSections.push("```\n");
    taskSections.push(
      "Use this checkpoint to resume work, avoid reprocessing data, or build on previous results.\n",
    );
  }

  // --- Pinned Slots (named, non-checkpoint) ---
  // Data-only section: dumps named pinned slots (any key other than
  // "checkpoint") so they are visible on every run. Update instructions
  // belong to the tool that owns the slot semantics (the `pin` tool's
  // MCP descriptor `description`) and are surfaced via `tools/list`.
  if (context.pinnedSlots && Object.keys(context.pinnedSlots).length > 0) {
    taskSections.push("## Pinned Slots\n");
    taskSections.push("Named pinned slots (always visible across runs):\n");
    // Sort keys for deterministic output (snapshot-friendly).
    for (const key of Object.keys(context.pinnedSlots).sort()) {
      const value = context.pinnedSlots[key];
      // Plain strings render as-is for readability; structured values get a
      // fenced JSON block so the agent can parse them unambiguously.
      if (typeof value === "string") {
        taskSections.push(`### ${key}`, value, "");
      } else {
        taskSections.push(`### ${key}`, "```json", JSON.stringify(value, null, 2), "```", "");
      }
    }
  }

  // --- Memory ---
  // Data-only section: dumps the agent's pinned memory list (working
  // set, tier 1). The archive tier is reachable via tool calls — those
  // instructions live in each tool's MCP descriptor `description` (the
  // `@appstrate/platform` tools `note` for writes, `recall_memory` for
  // searches, surfaced via `tools/list`). Section omitted when no
  // memories are pinned.
  if (context.memories && context.memories.length > 0) {
    taskSections.push("## Memory\n");
    taskSections.push("Pinned memories (always visible across runs):\n");
    for (const mem of context.memories) {
      const date = mem.createdAt ? ` (${new Date(mem.createdAt).toISOString()})` : "";
      taskSections.push(`- ${mem.content}${date}`);
    }
    taskSections.push("");
  }

  // --- Deliverables (platform-managed, opt-in) ---
  // One rule in every form: what the agent writes is published with its content, what code
  // produces is swept from `./outputs/`, which only a run with a workspace has.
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

  return {
    systemPrompt: sections.join("\n"),
    task:
      taskSections.length > 0
        ? taskSections.join("\n") + "\n---\n\n" + opts.template
        : opts.template,
  };
}

/** The `## System` lines after the identity, for a run in a sandbox. */
function renderSandboxEnvironment(sections: string[], opts: PlatformPromptOptions): void {
  sections.push("You execute a specific task inside an isolated, ephemeral container.\n");

  sections.push("### Environment");
  sections.push(
    "- **Ephemeral container**: This container is destroyed when your run ends. " +
      "Any files you create, modifications you make, or data you store on the filesystem will be permanently lost. " +
      "Do NOT rely on the filesystem for persistence.",
  );
  // Workspace bullet. It names no input file: the task's `## Files` section
  // lists them when the run has some, so the system prompt reads the same
  // whether it does or not (and a run without files is never told to look
  // in an empty directory).
  renderMachineBullets(
    sections,
    opts,
    CONTAINER_MACHINE,
    "- **Workspace**: Your current working directory is the agent workspace. " +
      "You may use the filesystem for temporary processing during this run only.",
  );
  sections.push("");
}

/** How the machine bullets name the machine the run's tools act on. */
interface MachineWording {
  /** Owner of a hard RAM/CPU limit: `container`, `sandbox`. */
  limitsOf: string;
  /** The allocation a sizing budget is for: `agent`, `sandbox`. */
  sizingOf: string;
  /** What shares guest RAM with the writable root, after "shared with". */
  guestRamSharedWith: string;
  /** What the microVM adds or shares capacity for, beside the run's own work. */
  microVmAlsoRuns: string;
  /** The work the sizing budget bounds. */
  sizedWork: string;
}

/** A loop running beside its workspace: the loop and its tools share one machine. */
const CONTAINER_MACHINE: MachineWording = {
  limitsOf: "container",
  sizingOf: "agent",
  guestRamSharedWith: "the agent, system, and sidecar",
  microVmAlsoRuns: "the system and sidecar",
  sizedWork: "agent work",
};

/** A sandbox the loop reaches through its tools: only the tools' work runs in it. */
const SANDBOX_MACHINE: MachineWording = {
  limitsOf: "sandbox",
  sizingOf: "sandbox",
  guestRamSharedWith: "everything running in the sandbox",
  microVmAlsoRuns: "the system",
  sizedWork: "your work",
};

/**
 * The facts of the machine the run's tools act on, shared by the container
 * and the sandbox forms: network, the tools the runtime image bakes, the
 * timeout, the workspace (`workspaceBullet`), its disk cap and the compute
 * allocation. Each line renders only from the option that states it.
 */
function renderMachineBullets(
  sections: string[],
  opts: PlatformPromptOptions,
  machine: MachineWording,
  workspaceBullet: string,
): void {
  const closed = opts.sandboxEgress === "closed";
  sections.push(
    closed
      ? "- **Network access**: none. HTTP, DNS and package registries are refused by the platform's " +
          "policy, not by an outage: do not retry. Reach external data and services through your integration tools."
      : "- **Network access**: Outbound HTTP/HTTPS is available. " +
          "Use `curl`, `fetch`, or any HTTP client to call public APIs and websites directly.",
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
            "(it takes a few seconds; the environment is discarded when the run ends)."),
    );
    sections.push(
      "- **PDF tools**: `pdftotext`, `pdfinfo`, `pdftoppm` and `pdfimages` (poppler) are installed. " +
        "Prefer `pdftotext` to extract the text of a PDF.",
    );
    sections.push(
      (closed
        ? "- **Shell tools**: `file`, `zip` and `unzip` are installed. "
        : "- **Shell tools**: `file`, `zip`, `unzip`, `git` and `curl` are installed. ") +
        "You are not root: system packages cannot be added during the run.",
    );
  }
  if (opts.timeoutSeconds) {
    sections.push(
      `- **Timeout**: You have ${opts.timeoutSeconds} seconds to complete this task. ` +
        "Work efficiently and output your result promptly.",
    );
  }
  sections.push(workspaceBullet);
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
        `All writes consume guest RAM shared with ${machine.guestRamSharedWith}. ` +
        (closed
          ? "Keep verification artifacts lean."
          : "Keep installations, clones, and verification artifacts lean."),
    );
  }
  if (opts.agentResources?.semantics === "limits") {
    sections.push(
      `- **Compute**: hard ${machine.limitsOf} limits: ${opts.agentResources.memoryMb} MiB RAM and ` +
        `${opts.agentResources.cpu} vCPU quota. ` +
        (opts.workspaceTmpfsSizeMb
          ? `The RAM-backed workspace counts toward this ${machine.limitsOf} RAM limit. `
          : "") +
        "Exceeding the memory limit can kill a process " +
        `(often exit 137); fit ${closed ? "" : "installations and "}verification work within this budget.`,
    );
  } else if (opts.agentResources?.semantics === "sizing") {
    sections.push(
      `- **Compute**: ${machine.sizingOf} sizing budget: ${opts.agentResources.memoryMb} MiB RAM and ` +
        `${opts.agentResources.cpu} vCPU. The microVM adds or shares capacity for ${machine.microVmAlsoRuns}, ` +
        `so the total visible capacity may be higher; keep ${machine.sizedWork} within this budget.`,
    );
  }
}

/**
 * The `## System` lines after the identity, for a run whose workspace is a
 * sandbox reached through its tools: what the workspace is and how paths name
 * it, then the facts of the sandbox's machine ({@link renderMachineBullets}).
 */
function renderRemoteSandboxEnvironment(sections: string[], opts: PlatformPromptOptions): void {
  sections.push(
    opts.sharedWorkspaceRoot
      ? "You execute a specific task in an ephemeral workspace that you reach through your tools and share with other runs.\n"
      : "You execute a specific task in an isolated, ephemeral workspace that you reach through your tools.\n",
  );
  sections.push("### Environment");
  renderMachineBullets(
    sections,
    opts,
    SANDBOX_MACHINE,
    opts.sharedWorkspaceRoot
      ? "- **Workspace**: your file and terminal tools act on the workspace of the run that launched you; every path is relative to its root. " +
          "That run, and others it launched, may be working in it at the same time and nothing locks a file: write to paths of your own, and change another run's file only when your task says so. " +
          `The files placed for you are under \`${opts.sharedWorkspaceRoot}\`. ` +
          "What you write stays there after your run ends: hand your work back by naming its paths in your result."
      : "- **Workspace**: your file and terminal tools act on the run's workspace; every path is relative to its root. " +
          "The workspace is destroyed when your run ends: do NOT rely on it for persistence.",
  );
  sections.push("");
}

/**
 * The `## System` lines after the identity, for a run without a sandbox: the timeout is the one
 * fact of its environment the agent can act on; everything else it reaches through its tools.
 */
function renderNoSandboxEnvironment(sections: string[], opts: PlatformPromptOptions): void {
  sections.push(
    "You execute a specific task through your tools only: you have no file system, shell or network access of your own.\n",
  );
  if (opts.timeoutSeconds) {
    sections.push("### Environment");
    sections.push(
      `- **Timeout**: You have ${opts.timeoutSeconds} seconds to complete this task. ` +
        "Work efficiently and output your result promptly.",
    );
    sections.push("");
  }
}
