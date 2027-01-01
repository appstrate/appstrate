// SPDX-License-Identifier: Apache-2.0

/**
 * The DOM React needs to lay plain elements out and to read back what it drew, for a test a static
 * render cannot serve: a hook's life, what an effect reads, a line kept or made anew. No layout, no
 * events, no focus, and a selector matches nothing.
 */

import { afterAll, beforeAll } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const noop = () => {};

class PlainNode {
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly style = { setProperty: noop, removeProperty: noop };
  readonly childNodes: PlainNode[] = [];
  readonly attributes = new Map<string, string>();
  parentNode: PlainNode | null = null;
  scrollHeight = 0;
  scrollWidth = 0;
  /** A field's text, and its caret, which stays at the start until it is moved. */
  value = "";
  selectionStart = 0;
  constructor(
    readonly ownerDocument: PlainDocument,
    readonly nodeType: number,
    readonly nodeName: string,
    public nodeValue = "",
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get children() {
    return this.childNodes.filter((child) => child.nodeType === 1);
  }
  get textContent(): string {
    return this.nodeType === 3
      ? this.nodeValue
      : this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes.length = 0;
    if (text) this.appendChild(this.ownerDocument.createTextNode(text));
  }
  get defaultValue() {
    return this.value;
  }
  set defaultValue(text: string) {
    this.value = text;
  }
  setSelectionRange(start: number) {
    this.selectionStart = start;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  appendChild(child: PlainNode) {
    return this.insertBefore(child, null);
  }
  insertBefore(child: PlainNode, before: PlainNode | null) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : Infinity, 0, child);
    return child;
  }
  removeChild(child: PlainNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  contains(node: PlainNode | null): boolean {
    return node === this || (node?.parentNode ? this.contains(node.parentNode) : false);
  }
  getRootNode(): PlainNode | PlainDocument {
    if (this.parentNode) return this.parentNode.getRootNode();
    return this === this.ownerDocument.body ? this.ownerDocument : this;
  }
  addEventListener = noop;
  removeEventListener = noop;
  scrollIntoView = noop;
  focus = noop;
  getAnimations = () => [];
  getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  });
  closest = () => null;
  querySelector = () => null;
  querySelectorAll = () => [];
  matches = () => false;
}

class PlainDocument {
  readonly nodeType = 9;
  readonly body = new PlainNode(this, 1, "BODY");
  /** As a browser says when nothing is focused. */
  readonly activeElement = this.body;
  readonly documentElement = this.body;
  addEventListener = noop;
  removeEventListener = noop;
  getElementById = () => null;
  querySelector = () => null;
  createElement = (name: string) => new PlainNode(this, 1, name.toUpperCase());
  createElementNS = (_: string, name: string) => new PlainNode(this, 1, name);
  /** Nothing is laid out. */
  elementFromPoint = (): object | null => null;
  createTextNode = (text: string) => new PlainNode(this, 3, "#text", String(text));
}

export type Drawn = HTMLElement &
  Record<string, unknown> & { attributes: ReadonlyMap<string, string> };

/** No layout: no size ever changes, and nothing drawn moves another. */
class SilentObserver {
  observe = noop;
  unobserve = noop;
  disconnect = noop;
}

/** Every element under `at`. */
export function elementsOf(at: HTMLElement): Drawn[] {
  return [...(at.childNodes as unknown as Drawn[])].flatMap((node) =>
    node.nodeType === 1 ? [node, ...elementsOf(node)] : [],
  );
}

/** What React runs: the plain document dispatches nothing. */
export const propsOf = (node: Drawn) =>
  node[Object.keys(node).find((key) => key.startsWith("__reactProps$"))!] as Record<
    "onClick" | "onChange" | "onKeyDown" | "onSubmit",
    (event?: object) => void
  >;

interface Fiber {
  type: unknown;
  memoizedProps: unknown;
  child: Fiber | null;
  sibling: Fiber | null;
}

/**
 * What every `Component` under `at`, a root, was last given, in the order of the page: a menu's or a
 * dialog's is read from it, open or not, as no popup is drawn here.
 */
export function givenTo<P>(at: HTMLElement, component: (props: P) => ReactNode): P[] {
  const given: P[] = [];
  const visit = (fiber: Fiber | null) => {
    for (let now = fiber; now; now = now.sibling) {
      if (now.type === component) given.push(now.memoizedProps as P);
      visit(now.child);
    }
  };
  const key = Object.keys(at).find((name) => name.startsWith("__reactContainer$"))!;
  const root = (at as Drawn)[key] as { stateNode: { current: Fiber } };
  visit(root.stateNode.current);
  return given;
}

/** The texts of `node`, each apart: of what was given to a popup, say. */
export const linesOf = (node: ReactNode) =>
  renderToStaticMarkup(node)
    .split(/<[^>]*>/)
    .filter(Boolean);

/**
 * Installs the document for the calling file, over the `window` it may already have, and removes it
 * after; returns a maker of root containers, one per mount. A file that sets a `window` of its own
 * calls this first: hooks run in the order they were declared, and the last one restores for good.
 */
export function installPlainDocument(): () => HTMLElement {
  const doc = new PlainDocument();
  const frames: ReturnType<typeof setTimeout>[] = [];
  // What Base UI asks of a browser before it touches an element.
  const browser = {
    document: doc,
    Node: PlainNode,
    Element: PlainNode,
    HTMLElement: PlainNode,
    HTMLIFrameElement: class {},
    KeyboardEvent: class {},
    FocusEvent: class {},
    MouseEvent: class {},
    getComputedStyle: () => ({
      animationName: "none",
      animationDuration: "0s",
      transitionDuration: "0s",
    }),
    requestAnimationFrame: (run: () => void) => {
      const frame = setTimeout(run, 0);
      frames.push(frame);
      return frame;
    },
    getSelection: () => null,
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    addEventListener: noop,
    removeEventListener: noop,
  };
  const saved = new Map<string, PropertyDescriptor | undefined>();
  beforeAll(() => {
    const { window } = globalThis as { window?: object };
    const installed = {
      ...browser,
      window: { matchMedia: () => ({ matches: false }), ...window, ...browser },
      ResizeObserver: SilentObserver,
      MutationObserver: SilentObserver,
      CSS: { escape: (text: string) => text },
      IS_REACT_ACT_ENVIRONMENT: true,
      // `getAnimations` answers the application's own reads: Base UI's wait for more of a browser.
      BASE_UI_ANIMATIONS_DISABLED: true,
    };
    for (const [name, value] of Object.entries(installed)) {
      saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    }
  });
  afterAll(async () => {
    // What React had posted as the last test ended still reads `window`.
    await new Promise(setImmediate);
    // A document that is gone draws nothing: a focus Base UI left for the next frame reads `Element`.
    for (const frame of frames) clearTimeout(frame);
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  return () => doc.createElement("div") as unknown as HTMLElement;
}
