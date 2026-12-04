'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { captureAnchor, locateAnchor } = require('../src/anchors');

const range = (line, character, endLine, endCharacter) => ({
  start: { line, character },
  end: { line: endLine, character: endCharacter },
});

test('captures exact UTF-16 character offsets inside a dirty line', () => {
  const text = 'const labels = "🍊🍇🍉";\n';
  const selection = range(0, 18, 0, 20);
  const anchor = captureAnchor(text, selection);
  assert.equal(anchor.text, '🍇');
  assert.deepEqual(locateAnchor(text, JSON.parse(JSON.stringify(anchor))), { range: selection, kind: 'exact' });
  assert.deepEqual(locateAnchor('// new\n' + text, anchor), { range: range(1, 18, 1, 20), kind: 'moved' });
});

test('captures CRLF exactly and locates across a change in line endings', () => {
  const text = 'heading\r\n  result();\r\nnext();\r\n';
  const selection = range(1, 2, 2, 0);
  const anchor = captureAnchor(text, selection);
  assert.equal(anchor.text, 'result();\r\n');
  assert.deepEqual(locateAnchor(text, anchor), { range: selection, kind: 'exact' });
  const edited = '\n' + text.replaceAll('\r\n', '\n');
  assert.deepEqual(locateAnchor(edited, anchor), { range: range(2, 2, 3, 0), kind: 'moved' });
});

test('finds the selected occurrence among identical lines following a nearby edit', () => {
  const source = 'function first() {\n  run();\n}\nfunction second() {\n  run();\n}\n';
  const anchor = captureAnchor(source, range(4, 2, 4, 7));
  const edited = '// inserted\n' + source.replace('first', 'initial');
  assert.deepEqual(locateAnchor(edited, anchor), { range: range(5, 2, 5, 7), kind: 'moved' });
});

test('marks an edited selection outdated even when a duplicate survives elsewhere', () => {
  const source = 'function first() {\n  run();\n}\nfunction second() {\n  run();\n}\n';
  const anchor = captureAnchor(source, range(1, 2, 1, 7));
  assert.deepEqual(locateAnchor(source.replace('run()', 'halt()'), anchor), {
    range: range(1, 2, 1, 2),
    kind: 'outdated',
  });
});

test('clamps an obsolete anchor to the end of the current document', () => {
  const anchor = captureAnchor('one\ntwo\nthree', range(2, 1, 2, 4));
  assert.deepEqual(locateAnchor('x', anchor), { range: range(0, 1, 0, 1), kind: 'outdated' });
});

test('ambiguous repeated context remains exact only in the unchanged source', () => {
  const source = 'identical();\n'.repeat(80);
  const selection = range(30, 0, 30, 9);
  const anchor = captureAnchor(source, selection);
  assert.deepEqual(locateAnchor(source, anchor), { range: selection, kind: 'exact' });
  assert.equal(locateAnchor('\n' + source, anchor).kind, 'outdated');
});

test('duplicating an entire original file makes its identical anchors ambiguous', () => {
  const text = 'function main() {\n  echo();\n}\n';
  const anchor = captureAnchor(text, range(1, 2, 1, 8));
  assert.equal(locateAnchor(text + text, anchor).kind, 'outdated');
});

test('handles zero-width ranges at the cursor, end of file, and in an empty document', () => {
  const text = 'alpha\nbeta\n';
  for (const [line, character] of [[0, 2], [2, 0]]) {
    const selection = range(line, character, line, character);
    const anchor = captureAnchor(text, selection);
    assert.equal(anchor.text, '');
    assert.deepEqual(locateAnchor(text, anchor), { range: selection, kind: 'exact' });
    assert.deepEqual(locateAnchor('\n' + text, anchor), {
      range: range(line + 1, character, line + 1, character),
      kind: 'moved',
    });
  }
  const point = range(0, 0, 0, 0);
  const empty = captureAnchor('', point);
  assert.deepEqual(locateAnchor('', empty), { range: point, kind: 'exact' });
  assert.equal(locateAnchor('new content', empty).kind, 'outdated');
});

test('follows a unique selected statement moved without its surrounding lines', () => {
  const anchor = captureAnchor('before();\nrecalculateBalance(id);\nafter();', range(1, 0, 1, 23));
  const moved = 'function repair() {\n  prepare();\n  recalculateBalance(id);\n}';
  assert.deepEqual(locateAnchor(moved, anchor), { range: range(2, 2, 2, 25), kind: 'moved' });
});
