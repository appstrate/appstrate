// SPDX-License-Identifier: Apache-2.0

/** Streaming-aware markdown renderer for assistant messages (GFM + prose). */

import { MarkdownTextPrimitive, useIsMarkdownCodeBlock } from "@assistant-ui/react-markdown";
import { defaultUrlTransform, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { TRANSCRIPT_PROSE_CLASS } from "@appstrate/ui/transcript/transcript-markdown";
import { LinkContent, RemoteImageLink } from "@appstrate/ui/transcript/remote-image-link";
import { parseFileUri } from "@appstrate/core/file-uri";
import { cn } from "@appstrate/ui/cn";
import { fileActivation } from "./file-activation.ts";
import { ReplyFilesContext, useReplyFiles } from "./reply-files.ts";
import { useChatHost } from "./runtime-context.ts";

/** A link's `appfile://` address is kept for {@link MarkdownLink}; every other URL is filtered as usual. */
const urlTransform: UrlTransform = (url, key) =>
  key === "href" && parseFileUri(url) ? url : defaultUrlTransform(url);

/** A file opened from the text: the text it stands in, underlined, without the base `button` look. */
const FILE_BUTTON_CLASS =
  "focus-visible:ring-ring inline-block max-w-full cursor-pointer rounded-sm text-left text-[length:inherit] leading-[inherit] text-inherit underline underline-offset-2 outline-none focus-visible:ring-2";

/**
 * Inline code that is a file's name opens it. Markdown makes a code element only once its closing
 * backtick arrived: a name being written never opens the file its first letters name.
 */
function MarkdownCode({
  node: _node,
  children,
  ...props
}: {
  node?: unknown;
  children?: React.ReactNode;
}) {
  const { openFile, t } = useChatHost();
  const files = useReplyFiles();
  const inBlock = useIsMarkdownCodeBlock();
  const file = !inBlock && typeof children === "string" ? files?.named(children) : undefined;
  const code = <code {...props}>{children}</code>;
  if (!file) return code;
  const { onActivate, label } = fileActivation(file, openFile, t);
  return (
    // Named by its own text, which the reader sees; the file it opens is its description.
    <button type="button" title={label} onClick={onActivate} className={FILE_BUTTON_CLASS}>
      {code}
    </button>
  );
}

/** What a link holds: neither an image nor a file's name in it is a control of its own. */
function LinkText({ children }: { children?: React.ReactNode }) {
  return (
    <ReplyFilesContext value={null}>
      <LinkContent>{children}</LinkContent>
    </ReplyFilesContext>
  );
}

/** A link to a stored file, by id: one the list does not hold opens too, the host answers for it. */
function FileLink({ id, children }: { id: string; children?: React.ReactNode }) {
  const { openFile, t } = useChatHost();
  const files = useReplyFiles();
  if (!files) return children;
  const listed = files.byId(id);
  // A link written without a text (`[](appfile://…)`, or only spaces) shows the file's name.
  const text = typeof children === "string" ? children.trim() : children;
  const content = text || listed?.name;
  if (!content) return null;
  const file = listed ?? { id, name: typeof text === "string" ? text : "" };
  const { onActivate, label } = fileActivation(file, openFile, t);
  return (
    <button
      type="button"
      title={label}
      onClick={onActivate}
      className={cn(FILE_BUTTON_CLASS, "text-primary font-medium")}
    >
      <LinkText>{content}</LinkText>
    </button>
  );
}

/**
 * Open links in a new tab so a click never navigates the chat SPA away — the
 * conversation stays mounted. A stored file's opens in the context panel, and an
 * address {@link urlTransform} emptied leaves its text.
 *
 * Declared at module scope, NOT inline in the `components` object below. An
 * arrow function written there is a NEW function identity on every render, so
 * React sees a new component TYPE and unmounts/remounts every anchor in the
 * answer on each frame — and the primitive's own `useMemo` over the component
 * map misses every time. During a stream that is once per animation frame.
 */
function MarkdownLink({
  node: _node,
  href,
  children,
  ...props
}: {
  node?: unknown;
  href?: string;
  children?: React.ReactNode;
}) {
  if (!href) return children;
  const fileId = parseFileUri(href);
  if (fileId) return <FileLink id={fileId}>{children}</FileLink>;
  return (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer">
      <LinkText>{children}</LinkText>
    </a>
  );
}

/** An answer is text a model wrote: an image is a link, never fetched (exfiltration channel). */
function MarkdownImage({ src, alt }: { node?: unknown; src?: string; alt?: string }) {
  return <RemoteImageLink src={src} alt={alt} />;
}

/** Stable identity for the same reason as {@link MarkdownLink}. */
const MARKDOWN_COMPONENTS = { a: MarkdownLink, code: MarkdownCode, img: MarkdownImage };

const REMARK_PLUGINS = [remarkGfm];

export function MarkdownText() {
  return <Markdown reveal />;
}

/** A text that arrives whole, drawn at once: the reveal would open on an empty block. */
export function WholeMarkdownText() {
  return <Markdown reveal={false} />;
}

function Markdown({ reveal }: { reveal: boolean }) {
  return (
    <MarkdownTextPrimitive
      remarkPlugins={REMARK_PLUGINS}
      // The typewriter reveal (`useSmooth`) is what makes a token feed read as
      // continuous, and it only works while it has a BACKLOG: its animator runs
      // one `requestAnimationFrame` loop that reveals
      // `deltaTime / min(maxCharIntervalMs, drainMs / remaining)` characters per
      // frame, and the moment it catches up with the stream it stops — the next
      // delivery restarts it, and that first frame reveals nothing. So a reveal
      // rate above the arrival rate paints exactly when the network delivers
      // (one frame late, with an idle frame after each catch-up) and the
      // smoothing is effectively off: the text advances in lots at whatever
      // cadence the provider and the transport batch it.
      //
      // `maxCharIntervalMs` is the ceiling on the gap BETWEEN characters, so
      // it is the reveal's top speed: 10 ms is ~1.6 characters per frame at
      // 60 fps, ~100 characters/s (~25 tokens/s) — below the output rate of
      // any model worth streaming, so a backlog persists and every frame
      // paints. `drainMs` is the second term of the same formula and takes
      // over whenever the backlog exceeds that pace: it is how long the
      // animator gives itself to clear what it holds, so in steady state the
      // reveal tracks the arrival rate exactly and trails it by `drainMs`.
      // 150 ms also bounds how long the tail takes to land after the stream
      // ends. The first character still paints on the frame after its byte
      // arrived — the top speed only applies once there is a backlog.
      //
      // `minCommitMs` stays at its default (0): the animator only paints on a
      // commit, so a commit floor below the frame rate turns the reveal into
      // steps.
      smooth={reveal && { drainMs: 150, maxCharIntervalMs: 10 }}
      className={TRANSCRIPT_PROSE_CLASS}
      components={MARKDOWN_COMPONENTS}
      urlTransform={urlTransform}
    />
  );
}
