// SPDX-License-Identifier: Apache-2.0

/**
 * How a tool call is presented, wherever it is made: the integration it acts through (its name
 * and icons) as `@appstrate/core/mcp-presentation` subjects. The Appstrate MCP server stamps
 * them on its results, a run's tool sources on its transcript's tool calls.
 */

import lucide from "@iconify-json/lucide/icons.json";
import { parseIcon } from "@appstrate/core/appearance";
import { escapeHtml } from "@appstrate/core/html";
import type {
  PresentationIcon,
  PresentationSubject,
  ToolPresentation,
} from "@appstrate/core/mcp-presentation";

/** An integration as a presentation names and draws it. */
export interface IntegrationIdentity {
  integration_package_id: string;
  display_name: string;
  icon?: string;
}

/** The identity of the integration `id` from its manifest. */
export function integrationIdentity(
  id: string,
  manifest: { name?: unknown; display_name?: unknown; icon?: unknown },
): IntegrationIdentity {
  const displayName =
    typeof manifest.display_name === "string" && manifest.display_name
      ? manifest.display_name
      : typeof manifest.name === "string" && manifest.name
        ? manifest.name
        : id;
  return {
    integration_package_id: id,
    // AFPS allows an empty `display_name`.
    display_name: displayName,
    ...(typeof manifest.icon === "string" && manifest.icon ? { icon: manifest.icon } : {}),
  };
}

/** The integration `id` as a presentation names and draws it; `identity` when it is known. */
export function integrationSubject(
  id: string,
  identity: IntegrationIdentity | undefined,
): PresentationSubject {
  const icon = identity?.icon;
  const icons = manifestIcons(icon);
  const parsed = parseIcon(icon);
  return {
    kind: "integration",
    id,
    ...(identity && { display_name: identity.display_name }),
    ...(icons ? { icons } : {}),
    // Only a token a surface draws from its own bundle; an image URL travels as `icons`.
    ...(parsed && parsed.kind !== "url" ? { icon } : {}),
  };
}

/** A call of a remote server's tool: its `title` there, else its `name` there. */
export function remoteToolCall(
  subject: PresentationSubject,
  name: string,
  title: string | undefined,
): ToolPresentation {
  return { call: "remote_tool", title: title || name, subject };
}

/** An `api_call`: its `method` when it reads as one, upper-cased, and how many `requests` it holds. */
export function proxiedRequest(
  subject: PresentationSubject,
  method: unknown,
  requests?: number,
): ToolPresentation {
  return {
    call: "proxied_request",
    ...(typeof method === "string" && method ? { method: method.toUpperCase() } : {}),
    ...(requests ? { requests } : {}),
    subject,
  };
}

function svgDataUri(shape: string, stroke: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${shape}</svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

/** A Lucide shape as one inline SVG icon per theme. */
export function themedIcons(shape: string): PresentationIcon[] {
  return [
    {
      src: svgDataUri(shape, "#18181b"),
      mimeType: "image/svg+xml",
      sizes: ["any"],
      theme: "light",
    },
    { src: svgDataUri(shape, "#fafafa"), mimeType: "image/svg+xml", sizes: ["any"], theme: "dark" },
  ];
}

/** The shapes of a Lucide icon or alias, from the embedded Iconify JSON of the set. */
function lucideShape(name: string): string | undefined {
  const icons: Readonly<Record<string, { body: string }>> = lucide.icons;
  const aliases: Readonly<Record<string, { parent: string }>> = lucide.aliases;
  if (Object.hasOwn(icons, name)) return icons[name]!.body;
  return Object.hasOwn(aliases, name) ? icons[aliases[name]!.parent]?.body : undefined;
}

/** Iconify's SVG endpoint: `{base}/{prefix}/{name}.svg`. */
const ICONIFY_SVG_BASE = "https://api.iconify.design";

/**
 * A manifest `icon` (`parseIcon`'s grammar) as MCP icons a client draws from `src` alone: an image
 * `https:` URL or `data:image/` URI as it is, a Lucide icon as inline SVGs (one per theme), an
 * emoji as an inline SVG, any other Iconify id as its file on Iconify. `undefined` for a value no
 * client may load: an `http:` URL, a Lucide name the set lacks.
 */
export function manifestIcons(value: unknown): PresentationIcon[] | undefined {
  const icon = parseIcon(value);
  if (!icon) return undefined;
  switch (icon.kind) {
    case "url": {
      // MCP icon rules: a client fetches only `https:` or an inline image.
      if (!/^(https:|data:image\/)/i.test(icon.src)) return undefined;
      const mime = /^data:(image\/[a-z0-9.+-]+)[;,]/i.exec(icon.src)?.[1];
      return [{ src: icon.src, ...(mime ? { mimeType: mime.toLowerCase() } : {}) }];
    }
    case "lucide": {
      const shape = lucideShape(icon.name);
      return shape === undefined ? undefined : themedIcons(shape);
    }
    case "iconify": {
      const [prefix, name] = icon.id.split(":");
      return [{ src: `${ICONIFY_SVG_BASE}/${prefix}/${name}.svg`, mimeType: "image/svg+xml" }];
    }
    case "emoji": {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><text x="12" y="12" font-size="18" text-anchor="middle" dominant-baseline="central">${escapeHtml(icon.emoji)}</text></svg>`;
      return [
        {
          src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
          mimeType: "image/svg+xml",
        },
      ];
    }
  }
}
