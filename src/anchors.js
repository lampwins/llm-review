'use strict';

const { createHash } = require('node:crypto');

const CONTEXT = 96;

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
  // A substantial selection can travel with a block whose surroundings have changed.
  if (quote.replace(/\s/g, '').length >= 12) consider(0, 0);
  return windows;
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
  const anchor = {
    start: positionAt(starts, start),
    end: positionAt(starts, end),
    text: quote,
    before,
    after,
    windows,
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
  let match = -1;
  for (const window of windows) {
    const offset = uniqueOffset(source, windowText(before, quote, after, window));
    if (offset < 0) continue;
    const candidate = offset + window[0];
    if (match >= 0 && match !== candidate) return outdated;
    match = candidate;
    // The full context contains every shorter window.
    if (window[0] === before.length && window[1] === after.length) break;
  }
  if (match < 0 && anchor.sourceDigest && digest(source) === anchor.sourceDigest) match = original;
  if (match < 0) return outdated;
  const range = { start: positionAt(starts, match), end: positionAt(starts, match + quote.length) };
  const same = range.start.line === anchor.start.line && range.start.character === anchor.start.character;
  return { range, kind: same ? 'exact' : 'moved' };
}

module.exports = { captureAnchor, locateAnchor };
