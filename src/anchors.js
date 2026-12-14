'use strict';

const { createHash } = require('node:crypto');

const CONTEXT = 96;
const DISTINCT_CONTEXT = 8;

function lineStarts(text) {
  const starts = [0];
  for (const ending of text.matchAll(/\r\n|[\r\n]/g)) {
    starts.push(ending.index + ending[0].length);
  }
  return starts;
}

function offsetAt(text, starts, point) {
  if (point.line >= starts.length) return text.length;
  const line = Math.max(0, point.line);
  let end = starts[line + 1] ?? text.length;
  if (line + 1 < starts.length) {
    end--;
    if (text[end] === '\n' && text[end - 1] === '\r') end--;
  }
  return Math.min(starts[line] + Math.max(0, point.character), end);
}

function positionAt(starts, offset) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (starts[mid] <= offset) low = mid;
    else high = mid;
  }
  return { line: low, character: offset - starts[low] };
}

function normalized(text) {
  return text.replace(/\r\n?/g, '\n');
}

function digest(text) {
  return createHash('sha256').update(text, 'utf16le').digest('hex');
}

function uniqueOffset(source, needle) {
  if (!needle) return -1;
  const first = source.indexOf(needle);
  if (first < 0 || source.indexOf(needle, first + 1) >= 0) return -1;
  return first;
}

function windowText(before, quote, after, [left, right]) {
  return before.slice(before.length - left) + quote + after.slice(0, right);
}

// Only save windows that distinguish this occurrence in the original document.
// A surviving duplicate must not inherit the thread when the reviewed line is removed.
function matchWindows(source, before, quote, after) {
  const windows = [];
  const seen = new Set();
  function consider(left, right) {
    left = Math.min(left, before.length);
    right = Math.min(right, after.length);
    const key = left + ',' + right;
    if (seen.has(key)) return;
    seen.add(key);
    const window = [left, right];
    if (uniqueOffset(source, windowText(before, quote, after, window)) >= 0) windows.push(window);
  }
  for (const length of [CONTEXT, 24, 8]) {
    consider(length, length);
    if (before) consider(length, 0);
    if (after) consider(0, length);
  }
  if (before && after) consider(4, 4);
  // A substantial selection can travel with a block whose surroundings have changed.
  if (quote.replace(/\s/g, '').length >= 12) consider(0, 0);
  return windows;
}

function flankText(context, length, left) {
  return left ? context.slice(-length) : context.slice(0, length);
}

// Remember how much of each boundary identified it even without the selected text.
function distinguishingFlank(source, context, left) {
  if (!context.trim()) return;
  for (const length of [8, 24, CONTEXT]) {
    const flank = flankText(context, length, left);
    if (flank.trim() && uniqueOffset(source, flank) >= 0) return flank.length;
    if (length >= context.length) break;
  }
}

function findFlank(source, context, minimum, left) {
  for (const length of [CONTEXT, 24, 8]) {
    const flank = flankText(context, length, left);
    if (flank.length < minimum) break;
    const match = uniqueOffset(source, flank);
    if (match >= 0) return { boundary: match + (left ? flank.length : 0), text: flank };
  }
}

function replacementRange(source, anchor, before, quote, after, match) {
  // Older anchors have no proof that a shorter boundary distinguished the
  // selection. Use their complete saved context on both sides.
  const lengths = anchor.flankLengths === undefined ? [before.length, after.length] : anchor.flankLengths;
  if (!lengths || !quote.trim() || !before.trim() || !after.trim()) return;
  const left = findFlank(source, before, lengths[0], true);
  const right = findFlank(source, after, lengths[1], false);
  if (!left || !right || !/[\p{L}\p{N}_]{2}/u.test(left.text + ' ' + right.text)) return;
  const start = left.boundary;
  const end = right.boundary;
  if (end <= start) return;
  if (start <= match && match + quote.length <= end) return;
  // In a refactor, two boundary fragments can survive far apart. A missing
  // selection can also leave only indentation between the boundaries.
  if (end - start > quote.length * 2 + CONTEXT || !source.slice(start, end).trim()) return;
  return { start, end };
}

function matchQuote(source, before, quote, after, windows) {
  const candidates = new Map();
  for (const window of windows) {
    const offset = uniqueOffset(source, windowText(before, quote, after, window));
    if (offset < 0) continue;
    const match = offset + window[0];
    if (window[0] === before.length && window[1] === after.length) return { match, full: true };
    const strength = windowText(before, '', after, window).replace(/\s/g, '').length;
    candidates.set(match, Math.max(candidates.get(match) ?? 0, strength));
  }
  const [best, rival] = [...candidates].sort((a, b) => b[1] - a[1]);
  if (!best) return { match: -1 };
  // A function heading can follow a short call while a few characters still
  // fit its former neighbor. Two substantial witnesses disagreeing are ambiguous.
  if (rival && (best[1] < DISTINCT_CONTEXT || rival[1] >= DISTINCT_CONTEXT)) return { ambiguous: true };
  return { match: best[0], strong: best[1] >= DISTINCT_CONTEXT };
}

function captureAnchor(text, range) {
  const starts = lineStarts(text);
  const a = offsetAt(text, starts, range.start);
  const b = offsetAt(text, starts, range.end);
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  const quote = text.slice(start, end);
  const before = normalized(text.slice(Math.max(0, start - CONTEXT), start));
  const after = normalized(text.slice(end, end + CONTEXT));
  const source = normalized(text);
  const windows = matchWindows(source, before, normalized(quote), after);
  const left = distinguishingFlank(source, before, true);
  const right = distinguishingFlank(source, after, false);
  const anchor = {
    start: positionAt(starts, start),
    end: positionAt(starts, end),
    text: quote,
    before,
    after,
    windows,
    flankLengths: left && right ? [left, right] : null,
  };
  // A highly repetitive file may have no distinguishing context at this position.
  if (!windows.length) anchor.sourceDigest = digest(source);
  return anchor;
}

function locateAnchor(text, anchor) {
  const source = normalized(text);
  const starts = lineStarts(source);
  const original = offsetAt(source, starts, anchor.start);
  const start = positionAt(starts, original);
  const outdated = { kind: 'outdated', range: { start, end: start } };
  const before = normalized(anchor.before);
  const quote = normalized(anchor.text);
  const after = normalized(anchor.after);
  const windows = anchor.windows ?? [[before.length, after.length]];
  const result = matchQuote(source, before, quote, after, windows);
  if (result.ambiguous) return outdated;
  let match = result.match;
  if (match < 0 && anchor.sourceDigest && digest(source) === anchor.sourceDigest) match = original;
  if (!result.full && !anchor.sourceDigest) {
    const revised = replacementRange(source, anchor, before, quote, after, match);
    if (revised) {
      if (result.strong) return outdated;
      return { kind: 'modified', range: { start: positionAt(starts, revised.start), end: positionAt(starts, revised.end) } };
    }
  }
  if (match < 0) return outdated;
  const range = { start: positionAt(starts, match), end: positionAt(starts, match + quote.length) };
  const same = range.start.line === anchor.start.line && range.start.character === anchor.start.character;
  return { range, kind: same ? 'exact' : 'moved' };
}

module.exports = { captureAnchor, locateAnchor };
