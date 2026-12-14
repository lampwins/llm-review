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

test('tracks an edited selection between its original boundaries when a duplicate survives elsewhere', () => {
  const source = 'function first() {\n  run();\n}\nfunction second() {\n  run();\n}\n';
  const anchor = captureAnchor(source, range(1, 2, 1, 7));
  const edited = '// new\n' + source.replace('run()', 'halt()');
  assert.deepEqual(locateAnchor(edited, anchor), {
    range: range(2, 2, 2, 8),
    kind: 'modified',
  });
  const again = '\n\n' + edited.replace('halt()', 'await start()');
  assert.deepEqual(locateAnchor(again, anchor), { range: range(4, 2, 4, 15), kind: 'modified' });
  assert.equal(locateAnchor(source.replace('run()', ''), anchor).kind, 'outdated');
  assert.equal(locateAnchor(source.slice(source.indexOf('function second')), anchor).kind, 'outdated');
});

test('a short call follows its function when neighboring functions trade places', () => {
  const first = 'function first() {\n  run();\n}\n';
  const second = 'function second() {\n  run();\n}\n';
  const anchor = captureAnchor(first + second, range(1, 2, 1, 7));
  assert.deepEqual(locateAnchor(second + first, anchor), { range: range(4, 2, 4, 7), kind: 'moved' });
  const third = 'function third() {\n  run();\n}\n';
  assert.equal(locateAnchor(third + second + first, anchor).kind, 'outdated');
});

test('a bounded replacement takes priority over the isolated old text in another block', () => {
  const source = 'function balance() {\n  return calculateBalance(id);\n}\n';
  const anchor = captureAnchor(source, range(1, 9, 1, 29));
  const modified = source.replace('calculateBalance(id)', 'ledger.total(id)') + 'audit(calculateBalance(id));\n';
  assert.deepEqual(locateAnchor(modified, anchor), { kind: 'modified', range: range(1, 9, 1, 25) });
});

test('relocates a revised multiline selection after line removal, including older serialized anchors', () => {
  const source = '// initial\r\nfunction choose() {\r\n  /* start */old(\r\n    value);/* end */\r\n}';
  const saved = captureAnchor(source, range(2, 13, 3, 11));
  const modified = source.replace('// initial\r\n', '').replace('old(\r\n    value);', 'choose("🍇");').replaceAll('\r\n', '\n');
  const expected = { kind: 'modified', range: range(1, 13, 1, 26) };
  assert.deepEqual(locateAnchor(modified, saved), expected);
  // A legacy anchor can use both full flanks if they still survive.
  const legacy = { ...saved };
  delete legacy.flankLengths;
  delete legacy.windows;
  assert.deepEqual(locateAnchor('// shifted\r\n' + source.replace('old(\r\n    value);', 'choose("🍇");'), legacy), {
    kind: 'modified', range: range(3, 13, 3, 26),
  });
});

test('repeated, missing or separated boundary fragments cannot identify a replacement', () => {
  const fragment = 'function doWork() {\n  return original;\n}\n';
  const anchor = captureAnchor(fragment, range(1, 9, 1, 17));
  const rewritten = fragment.replace('original', 'replacement');
  assert.equal(locateAnchor(rewritten + rewritten, anchor).kind, 'outdated');
  assert.equal(locateAnchor(fragment.replace('original', '  '), anchor).kind, 'outdated');
  assert.equal(locateAnchor(fragment.replace('original', 'elsewhere();\n'.repeat(200)), anchor).kind, 'outdated');
  const legacy = captureAnchor('{original}', range(0, 1, 0, 9));
  delete legacy.flankLengths;
  assert.equal(locateAnchor('{someDifferentCode}', legacy).kind, 'outdated');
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
