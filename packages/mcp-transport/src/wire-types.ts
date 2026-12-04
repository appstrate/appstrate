// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The MCP wire shapes a surface handler returns, declared here so the surface depends on no SDK
 * generation. They are structural: the v1 and v2 SDK types of the same shapes are assignable to
 * them, and each binding hands them to its SDK as the shape that SDK declares.
 */

export type WireMeta = { [key: string]: unknown };

/**
 * A tool's JSON Schema. A property schema is `any`: the v1 SDK types it `object`, the v2 SDK a
 * JSON value, and each is only assignable to the other through a type that accepts both.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WireJsonSchema = { type: "object"; properties?: { [k: string]: any }; required?: string[] } & {
  [k: string]: unknown;
};

interface WireIcon {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: "light" | "dark";
}

export type WireContentBlock =
  | { type: "text"; text: string; annotations?: object; _meta?: WireMeta }
  | { type: "image"; data: string; mimeType: string; annotations?: object; _meta?: WireMeta }
  | { type: "audio"; data: string; mimeType: string; annotations?: object; _meta?: WireMeta }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      title?: string;
      description?: string;
      mimeType?: string;
      icons?: WireIcon[];
      annotations?: object;
      _meta?: WireMeta;
    }
  | {
      type: "resource";
      resource: WireResourceContents;
      annotations?: object;
      _meta?: WireMeta;
    };

export type WireResourceContents =
  | { uri: string; mimeType?: string; text: string; _meta?: WireMeta }
  | { uri: string; mimeType?: string; blob: string; _meta?: WireMeta };

export interface WireTool {
  [key: string]: unknown;
  name: string;
  title?: string;
  description?: string;
  inputSchema: WireJsonSchema;
  outputSchema?: WireJsonSchema;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  icons?: WireIcon[];
  _meta?: WireMeta;
}

export interface WireCallToolResult {
  [key: string]: unknown;
  content: WireContentBlock[];
  structuredContent?: { [k: string]: unknown };
  isError?: boolean;
  _meta?: WireMeta;
}

export interface WireResource {
  [key: string]: unknown;
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  icons?: WireIcon[];
  annotations?: object;
  _meta?: WireMeta;
}

export interface WireReadResourceResult {
  [key: string]: unknown;
  contents: WireResourceContents[];
  _meta?: WireMeta;
}

export interface WirePrompt {
  [key: string]: unknown;
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; title?: string; description?: string; required?: boolean }[];
  icons?: WireIcon[];
  _meta?: WireMeta;
}

export interface WireGetPromptResult {
  [key: string]: unknown;
  description?: string;
  messages: { role: "user" | "assistant"; content: WireContentBlock }[];
  _meta?: WireMeta;
}

/** The only notification a handler sends: progress of a request that carried a progress token. */
export interface WireProgressNotification {
  method: "notifications/progress";
  params: { progressToken: string | number; progress: number; total?: number; message?: string };
}
