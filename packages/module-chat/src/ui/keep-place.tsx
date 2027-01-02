// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";
import { useAuiState } from "@assistant-ui/react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  HISTORY_MERGE_TAG,
  SKIP_DOM_SELECTION_TAG,
  type LexicalNode,
  type PointType,
} from "lexical";

const $lines = () => $getRoot().getChildren().filter($isElementNode);
const lengthOf = (nodes: readonly LexicalNode[]) =>
  nodes.reduce((sum, node) => sum + node.getTextContent().length, 0);

/** Where a point of the field stands in the draft's text. */
function $offsetOf(point: PointType): number {
  const node = point.getNode();
  // A place among the line's children, or in one of its texts.
  const among = $isElementNode(node);
  const before = among ? node.getChildren().slice(0, point.offset) : node.getPreviousSiblings();
  const above = (among ? node : node.getParentOrThrow()).getPreviousSiblings();
  return lengthOf(above) + above.length + lengthOf(before) + (among ? 0 : point.offset);
}

function $caretTo(offset: number): void {
  let left = offset;
  for (const line of $lines()) {
    const length = lengthOf([line]);
    if (left > length) {
      left -= length + 1;
      continue;
    }
    let index = 0;
    for (const child of line.getChildren()) {
      if ($isTextNode(child) && left <= lengthOf([child])) return void child.select(left, left);
      if (left === 0) break;
      left -= lengthOf([child]);
      index++;
    }
    return void line.select(index, index);
  }
}

/**
 * A child of the library's field. The library draws a text written from outside by filling the
 * field again: the caret goes to its end, the focus to the field, and undo empties a field that
 * opened on a text.
 */
export function KeepPlace() {
  const [editor] = useLexicalComposerContext();
  const text = useAuiState((s) => s.composer.text);
  const opening = useRef(true);
  useEffect(() => {
    const opens = opening.current;
    opening.current = false;
    // What is on screen: the library's update of this same effect pass is not committed yet.
    const { shown, caret } = editor.getEditorState().read(() => {
      const selection = $getSelection();
      return {
        shown: $lines()
          .map((line) => line.getTextContent())
          .join("\n"),
        caret: $isRangeSelection(selection) ? $offsetOf(selection.focus) : null,
      };
    });
    if (shown === text) return;
    // They join those of the library's update, which is committed with this one.
    const tags = opens ? [HISTORY_MERGE_TAG] : [];
    if (editor.getRootElement() !== document.activeElement) tags.push(SKIP_DOM_SELECTION_TAG);
    editor.update(
      () => {
        // In an empty field it stands before nothing: after what comes.
        if (shown && caret !== null && text.startsWith(shown.slice(0, caret))) $caretTo(caret);
      },
      { tag: tags },
    );
  }, [editor, text]);
  return null;
}
