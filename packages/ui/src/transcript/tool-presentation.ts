// SPDX-License-Identifier: Apache-2.0

/**
 * How a tool call is shown, in the chat, its context panel and the run Journal ({@link showCall}): from
 * the presentation the platform gives the call (`@appstrate/core/mcp-presentation`), else
 * its own name and what its arguments name.
 */

import {
  BookOpenIcon,
  BrainIcon,
  EyeIcon,
  FileTextIcon,
  MessageCircleQuestionIcon,
  PencilIcon,
  PlayIcon,
  PlugIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  UploadIcon,
  WrenchIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";
import {
  APPSTRATE_TOOL_NAMES,
  PLATFORM_INTEGRATION_ID,
  platformToolName,
} from "@appstrate/core/integration";
import { type PresentationSubject, type ToolPresentation } from "@appstrate/core/mcp-presentation";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { runCallLabel } from "./run-call.ts";
import type { TranscriptTranslate } from "./transcript-text.ts";

type MessageEntry = Extract<PublicTranscriptEntry, { kind: "message" }>;
/** A tool call as its assistant message records it. */
export type ToolCallPart = Extract<MessageEntry["parts"][number], { type: "tool_call" }>;
/** A tool call's response, as its tool message records it. */
export type ToolResponsePart = Extract<
  MessageEntry["parts"][number],
  { type: "tool_call_response" }
>;

export interface ShownCall {
  /** Drawn unless `subject` is. */
  Icon: LucideIcon;
  label: string;
  idText?: string;
  subject?: PresentationSubject;
}

function stringField(input: unknown, key: string): string | undefined {
  const value = asRecordOrNull(input)?.[key];
  return typeof value === "string" && value ? value : undefined;
}

/** The tools of the platform's integration that the chat has too: a run's call reads as the chat's. */
const CHAT_TOOLS: ReadonlySet<string> = new Set([
  "start_run",
  "note",
  "edit_note",
  "pin",
  "recall_memory",
  "propose_settings",
  ASK_USER_TOOL_NAME,
  ...APPSTRATE_TOOL_NAMES,
]);

const PLATFORM_TOOL_PREFIX = platformToolName("");

/** The platform's own name of a tool, which a hosted run is given under its integration's namespace. */
export function platformOwnName(toolName: string): string {
  return toolName.startsWith(PLATFORM_TOOL_PREFIX)
    ? toolName.slice(PLATFORM_TOOL_PREFIX.length)
    : toolName;
}

/** `call_integration_tool`'s tool, without its `{namespace}__` (no namespace holds `__`). */
function integrationToolName(input: unknown): string | undefined {
  const id = stringField(input, "tool");
  const cut = id?.indexOf("__") ?? -1;
  return id && cut > 0 ? id.slice(cut + 2) : id;
}

/** A `describe` given `ids`: every id it names, in order. */
function describedIds(input: unknown): string | undefined {
  const ids = asRecordOrNull(input)?.ids;
  const named = Array.isArray(ids) ? ids.filter((id) => typeof id === "string" && id) : [];
  return named.length > 0 ? named.join(", ") : undefined;
}

/** The system integration serving the terminal and file tools; its id is the platform's stamp. */
const SANDBOX_INTEGRATION_ID = "@appstrate/sandbox";

/** A command's first line, « … » telling that more follow. */
function firstLine(text: string): string | undefined {
  const [first, ...rest] = text.trim().split("\n");
  return first ? `${first.trimEnd()}${rest.length > 0 ? " …" : ""}` : undefined;
}

/** What a terminal or file tool's call names: its command, else the pattern it looks for, else its path. */
function workspaceTarget(input: unknown): string | undefined {
  const command = stringField(input, "command");
  return command
    ? firstLine(command)
    : (stringField(input, "pattern") ?? stringField(input, "path"));
}

/** The sentence the model gave its command (`bash`'s optional `description`), on one line. */
function commandDescription(input: unknown): string | undefined {
  if (!stringField(input, "command")) return undefined;
  return stringField(input, "description")?.replace(/\s+/g, " ").trim() || undefined;
}

function ownTarget(
  toolName: string,
  input: unknown,
  packageId: string | undefined,
): { Icon: LucideIcon; target?: string } {
  switch (toolName) {
    case "invoke_operation":
      return { Icon: ZapIcon, target: stringField(input, "operation_id") };
    case "start_run":
    case "continue_run":
      return { Icon: PlayIcon, target: runCallLabel(input, packageId) };
    case "call_integration_tool":
      return { Icon: PlugIcon, target: integrationToolName(input) };
    case "import_package_file":
      return { Icon: UploadIcon, target: stringField(input, "file_uri") };
    case "search":
      return { Icon: SearchIcon, target: stringField(input, "query") };
    case "describe":
      return { Icon: BookOpenIcon, target: stringField(input, "id") ?? describedIds(input) };
    case "read":
    case "read_resource":
      return {
        Icon: FileTextIcon,
        target: stringField(input, "uri") ?? stringField(input, "path"),
      };
    case "note":
    case "edit_note":
    case "pin":
      return { Icon: BrainIcon, target: stringField(input, "key") };
    case "recall_memory":
      return { Icon: BrainIcon, target: stringField(input, "q") };
    case "propose_settings":
      return { Icon: SlidersHorizontalIcon };
    case ASK_USER_TOOL_NAME:
      return { Icon: MessageCircleQuestionIcon };
    // Pi's own tools, under these names in a run executed by the CLI.
    case "bash":
    case "write":
    case "edit":
    case "grep":
    case "find":
    case "ls":
      return { Icon: WrenchIcon, target: workspaceTarget(input) };
    default:
      return { Icon: WrenchIcon };
  }
}

/** POST draws an action, not a creation: it does not say what the request does. */
function methodIcon(method: string): LucideIcon | undefined {
  switch (method) {
    case "GET":
    case "HEAD":
      return EyeIcon;
    case "POST":
      return ZapIcon;
    case "PUT":
    case "PATCH":
      return PencilIcon;
    case "DELETE":
      return Trash2Icon;
    default:
      return undefined;
  }
}

function verbOf(method: string, t: TranscriptTranslate): string {
  return t(`tool.verb.${method}`, { defaultValue: method });
}

export function subjectName(subject: PresentationSubject): string {
  return subject.display_name ?? subject.id;
}

/** What the call acted on, for the variants that name one. */
export function presentationSubject(
  presentation: ToolPresentation | undefined,
): PresentationSubject | undefined {
  return presentation && "subject" in presentation ? presentation.subject : undefined;
}

/** The HTTP method of a call that has one (an operation, a proxied request), upper-cased. */
export function presentationMethod(presentation: ToolPresentation | undefined): string | undefined {
  return presentation?.call === "operation" || presentation?.call === "proxied_request"
    ? presentation.method?.toUpperCase()
    : undefined;
}

/**
 * What the chat draws for a subject: its manifest icon token (a Lucide one comes from the bundle,
 * nothing is fetched), else the light image a client draws, else the first.
 */
export function subjectIconSrc(subject: PresentationSubject): string | undefined {
  if (subject.icon) return subject.icon;
  const icons = subject.icons;
  return (icons?.find((icon) => icon.theme !== "dark") ?? icons?.[0])?.src;
}

/** The path a proxied request targets, without origin, query or fragment. */
function targetPath(request: unknown): string | undefined {
  const target = stringField(request, "target");
  if (!target) return undefined;
  try {
    return new URL(target).pathname;
  } catch {
    return target.split(/[?#]/, 1)[0] || undefined;
  }
}

/**
 * A label reads « domain · what »: « Agents · Lecture » for an operation, « Gmail · Lecture » or
 * « Gmail · 3 requêtes » for a proxied request, « GitHub · Search issues » for a remote tool (a
 * proxied request's own English label is never shown), else the tool's own name. A sandbox call is
 * identified by its command, pattern or path, and a command the model described reads as that
 * sentence: what the model says it does, so the command is always given with it. A run calling the
 * platform's own tools reads as the chat calling them. An external tool reads as its own name,
 * whatever tool of the platform shares it.
 */
export function showCall(
  call: {
    toolName: string;
    args: unknown;
    presentation?: ToolPresentation | undefined;
    /** The package of the run it launched, once known. */
    packageId?: string | undefined;
    /** The tool is external: the run's caller executes it. */
    client?: boolean | undefined;
  },
  t: TranscriptTranslate,
): ShownCall {
  if (call.client) return { Icon: PlugIcon, label: call.toolName };
  const ownName = platformOwnName(call.toolName);
  const own = ownTarget(ownName, call.args, call.packageId);
  const ownLabel = t(`tool.name.${ownName}`, { defaultValue: ownName });
  const p = call.presentation;
  const plain = (): ShownCall => ({
    Icon: own.Icon,
    label: ownLabel,
    ...(own.target ? { idText: own.target } : {}),
  });
  if (!p) return plain();
  switch (p.call) {
    case "operation": {
      const method = p.method.toUpperCase();
      const Icon = methodIcon(method) ?? own.Icon;
      const idText = p.subject ? subjectName(p.subject) : own.target;
      return {
        Icon,
        label: p.tag
          ? `${t(`tool.tag.${p.tag}`, { defaultValue: p.tag })} · ${verbOf(method, t)}`
          : ownLabel,
        ...(idText ? { idText } : {}),
        ...(p.subject ? { subject: p.subject } : {}),
      };
    }
    case "proxied_request": {
      const method = p.method?.toUpperCase();
      const requests = asRecordOrNull(asRecordOrNull(call.args)?.arguments)?.requests;
      const path =
        method && p.requests === 1 && Array.isArray(requests) ? targetPath(requests[0]) : undefined;
      const what = method
        ? verbOf(method, t)
        : p.requests !== undefined && p.requests > 1
          ? t("tool.requests", { count: p.requests })
          : t("tool.name.call_integration_tool");
      return {
        Icon: (method ? methodIcon(method) : undefined) ?? own.Icon,
        label: `${subjectName(p.subject)} · ${what}`,
        ...(path ? { idText: path } : {}),
        subject: p.subject,
      };
    }
    case "remote_tool": {
      if (p.subject.id === PLATFORM_INTEGRATION_ID && CHAT_TOOLS.has(ownName)) {
        return { ...plain(), subject: p.subject };
      }
      const sandbox = p.subject.id === SANDBOX_INTEGRATION_ID;
      const idText = sandbox ? workspaceTarget(call.args) : undefined;
      return {
        Icon: own.Icon,
        label:
          (sandbox ? commandDescription(call.args) : undefined) ??
          `${subjectName(p.subject)} · ${p.title}`,
        ...(idText ? { idText } : {}),
        subject: p.subject,
      };
    }
    case "caller":
      return {
        Icon: own.Icon,
        label: ownLabel,
        idText: subjectName(p.subject),
        subject: p.subject,
      };
    case "search":
      return plain();
  }
}
