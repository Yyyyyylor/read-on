import { isMutedRubyNode } from '@/utils/ruby';

const isInertText = (node: Node): boolean => {
  if (isMutedRubyNode(node)) return true;
  let p: Node | null = node.parentNode;
  while (p) {
    if (p.nodeType === Node.ELEMENT_NODE && (p as Element).hasAttribute('cfi-inert')) return true;
    p = p.parentNode;
  }
  return false;
};

/** range.toString() minus any inert (gloss) text — the matching baseline. */
export const rangeTextExcludingInert = (base: Range): string => {
  const root = base.commonAncestorContainer;
  const doc = root.ownerDocument ?? (root as Document);
  if (root.nodeType === Node.TEXT_NODE) {
    if (isInertText(root)) return '';
    return (root as Text).data.slice(base.startOffset, base.endOffset);
  }
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let out = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!base.intersectsNode(node) || isInertText(node)) continue;
    const text = node as Text;
    const from = node === base.startContainer ? base.startOffset : 0;
    const to = node === base.endContainer ? base.endOffset : text.data.length;
    if (to > from) out += text.data.slice(from, to);
  }
  return out;
};

// Extract the sub-range covering [start, end) of base.toString() excluding inert text.
export const getTextSubRange = (base: Range, start: number, end: number): Range | null => {
  if (start < 0 || end <= start) return null;
  const root = base.commonAncestorContainer;
  const doc = root.ownerDocument ?? (root as Document);
  const textNodes = function* () {
    if (root.nodeType === Node.TEXT_NODE) {
      yield root;
      return;
    }
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!isInertText(node)) yield node;
    }
  };
  let pos = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  for (const node of textNodes()) {
    if (!base.intersectsNode(node)) continue;
    const text = node as Text;
    const from = node === base.startContainer ? base.startOffset : 0;
    const to = node === base.endContainer ? base.endOffset : text.data.length;
    if (to <= from) continue;
    const len = to - from;
    if (!startNode && pos + len > start) {
      startNode = text;
      startOffset = from + (start - pos);
    }
    if (startNode && pos + len >= end) {
      const range = doc.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(text, from + (end - pos));
      return range;
    }
    pos += len;
  }
  return null;
};

// The document selection when it is a non-empty range inside `container`;
// null for no selection, a collapsed one, or one made somewhere else.
export const getSelectionRangeWithin = (container: Node | null): Range | null => {
  if (!container) return null;
  const sel = container.ownerDocument?.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;
  if (!range.toString().trim()) return null;
  return range;
};

// Map a selection made in the overlay's clone of a paragraph onto the paragraph
// in the book document (#6200). The clone is the paragraph range's
// cloneContents() re-parsed from HTML, so its text matches the source's
// character for character: the selection's character offsets within the clone
// address the same text in the source range. Injected (cfi-inert) text and
// muted ruby are skipped on both sides, as getTextSubRange does.
export const mapCloneSelectionToSource = (
  cloneRoot: Node,
  selection: Range,
  source: Range,
): Range | null => {
  const doc = cloneRoot.ownerDocument;
  if (!doc || !cloneRoot.contains(selection.commonAncestorContainer)) return null;
  const before = doc.createRange();
  before.selectNodeContents(cloneRoot);
  before.setEnd(selection.startContainer, selection.startOffset);
  const start = rangeTextExcludingInert(before).length;
  const length = rangeTextExcludingInert(selection).length;
  if (length === 0) return null;
  try {
    return getTextSubRange(source, start, start + length);
  } catch {
    return null;
  }
};

// Character offsets, in the paragraph's text as the clone sees it (injected
// text skipped), of the part of `target` that lies inside `paragraph`; null
// when the two do not overlap. Lets an annotation drawn on the book page be
// painted at the same place on the paragraph's clone (#6200).
export const getRangeOffsetsInParagraph = (
  paragraph: Range,
  target: Range,
): { start: number; end: number } | null => {
  try {
    if (paragraph.comparePoint(target.endContainer, target.endOffset) < 0) return null;
    if (paragraph.comparePoint(target.startContainer, target.startOffset) > 0) return null;
    const doc = paragraph.startContainer.ownerDocument;
    if (!doc) return null;
    const clipped = doc.createRange();
    if (paragraph.comparePoint(target.startContainer, target.startOffset) < 0) {
      clipped.setStart(paragraph.startContainer, paragraph.startOffset);
    } else {
      clipped.setStart(target.startContainer, target.startOffset);
    }
    if (paragraph.comparePoint(target.endContainer, target.endOffset) > 0) {
      clipped.setEnd(paragraph.endContainer, paragraph.endOffset);
    } else {
      clipped.setEnd(target.endContainer, target.endOffset);
    }
    const before = doc.createRange();
    before.setStart(paragraph.startContainer, paragraph.startOffset);
    before.setEnd(clipped.startContainer, clipped.startOffset);
    const start = rangeTextExcludingInert(before).length;
    const length = rangeTextExcludingInert(clipped).length;
    return length > 0 ? { start, end: start + length } : null;
  } catch {
    return null;
  }
};
