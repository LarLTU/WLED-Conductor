// Preact 11 doesn't add "px" to numbers in inline styles, so `marginTop: 12` is silently ignored.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

/** Properties where a plain number is right. */
const UNITLESS = new Set(['flex', 'flexGrow', 'flexShrink', 'fontWeight', 'lineHeight', 'opacity', 'order', 'zIndex']);

/** The code of every `style={…}`, with the braces matched and what is inside quotes blanked. */
function styles(source: string): string[] {
  return [...source.matchAll(/\bstyle=\{/g)].map((m) => {
    const start = m.index + m[0].length;
    let end = start;
    for (let depth = 1; depth > 0 && end < source.length; end++) {
      if (source[end] === '{') depth++;
      else if (source[end] === '}') depth--;
    }
    return source.slice(start, end - 1).replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "''");
  });
}

/** "prop: value" of every inline-style length given as a plain number other than 0. */
function bareNumbers(source: string): string[] {
  const out: string[] = [];
  for (const style of styles(source)) {
    for (const [, prop, value] of style.matchAll(/([A-Za-z]+):\s*([^,{}]*)/g)) {
      // The value itself, either answer of a condition, or what follows || and &&.
      if (!UNITLESS.has(prop) && /(^|[?:|&(]\s*)-?(?!0\b(?!\.))\d/.test(value)) out.push(`${prop}: ${value.trim()}`);
    }
  }
  return out;
}

test('the check finds plain numbers and leaves units, 0 and unitless properties alone', () => {
  assert.deepEqual(bareNumbers('<p style={{ marginTop: 12, position: "relative" }}>'), ['marginTop: 12']);
  assert.deepEqual(bareNumbers('<p style={{ marginBottom: on ? 10 : 4 }}>'), ['marginBottom: on ? 10 : 4']);
  assert.deepEqual(bareNumbers("<p style={{ marginBottom: on ? '10px' : 4 }}>"), ["marginBottom: on ? '' : 4"]);
  assert.deepEqual(bareNumbers('<p style={{ marginTop: gap || 12, marginBottom: open && 8 }}>'), ['marginTop: gap || 12', 'marginBottom: open && 8']);
  assert.deepEqual(bareNumbers('<p style={bad ? { marginTop: -4 } : undefined}>'), ['marginTop: -4']);
  assert.deepEqual(bareNumbers("<p style={{ gap: '18px', minWidth: 0, fontWeight: 600, flex: 1, width: `${pct}%` }}>"), []);
});

test('inline styles give lengths a unit', () => {
  const web = path.join(import.meta.dirname, '../web/src');
  const files = readdirSync(web, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'));
  assert.ok(files.length > 10, 'found the UI files');
  const bad = files.flatMap((f) => bareNumbers(readFileSync(path.join(web, f), 'utf8')).map((b) => `${f}: ${b}`));
  assert.deepEqual(bad, []);
});
