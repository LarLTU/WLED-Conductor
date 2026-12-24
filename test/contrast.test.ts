// Text colors must be readable on what they are shown on: 4.5:1 (WCAG AA), in the dark and the light theme.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

type Rgb = [number, number, number];

const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8');
/** The `--name: #rrggbb` of a `:root` block; the light one only has what differs from the dark one. */
const colors = (block: string) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));
const [darkBlock, lightBlock] = [...css.matchAll(/:root \{[^}]*\}/g)].map((m) => m[0]);
const dark = colors(darkBlock);
const themes = { dark, light: { ...dark, ...colors(lightBlock) } };

const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const luminance = (c: Rgb) => {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** `part` of a color over another, like color-mix() on a badge. */
const over = (top: Rgb, part: number, under: Rgb) => top.map((v, i) => v * part + under[i] * (1 - part)) as Rgb;

for (const [theme, c] of Object.entries(themes)) {
  test(`text is readable in the ${theme} theme`, () => {
    assert.ok(c.text && c.panel && c.ok, 'found the colors');
    const low: string[] = [];
    const check = (what: string, text: Rgb, on: Rgb) => {
      const ratio = contrast(text, on);
      if (ratio < 4.5) low.push(`${what}: ${ratio.toFixed(2)}`);
    };
    for (const name of ['text', 'muted', 'faint', 'ok', 'warn', 'bad', 'hold', 'accent-strong']) {
      for (const on of ['bg', 'panel', 'panel-2']) check(`${name} on ${on}`, rgb(c[name]), rgb(c[on]));
    }
    // Badges: the text on a light wash of a color.
    for (const [name, wash, part] of [['ok', 'ok', 0.16], ['warn', 'warn', 0.16], ['bad', 'bad', 0.16], ['hold', 'hold', 0.18], ['accent-strong', 'accent', 0.18]] as const) {
      for (const on of ['panel', 'panel-2']) check(`${name} badge on ${on}`, rgb(c[name]), over(rgb(c[wash]), part, rgb(c[on])));
    }
    // The state on the show card, at the strongest point of the card's wash, and a link in a warning.
    for (const name of ['ok', 'hold', 'info', 'accent-strong']) check(`${name} state`, rgb(c[name]), over(rgb(c[name]), 0.16, rgb(c.panel)));
    check('state without a color', rgb(c.muted), over(rgb(c.faint), 0.16, rgb(c.panel)));
    for (const [name, wash] of [['accent-strong', 'warn'], ['accent-strong', 'bad'], ['text', 'warn'], ['muted', 'warn']]) check(`${name} in a ${wash} notice`, rgb(c[name]), over(rgb(c[wash]), 0.09, rgb(c.panel)));
    check('main button', rgb(c['accent-ink']), rgb(c.accent));
    assert.deepEqual(low, []);
  });
}
