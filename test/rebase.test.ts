// Edits in the settings cards while what is saved changes elsewhere.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { differs, rebase } from '../shared/rebase.js';

const base = { url: 'mqtt://a', username: 'lights', password: '********', prefix: 'wled' };
const login = ['url', 'username', 'password'] as const;

test('fields without edits follow what is saved, edited ones keep their edit', () => {
  const next = rebase({ ...base, username: 'lamps' }, base, { ...base, prefix: 'other' }, [...login]);
  assert.deepEqual(next, { ...base, username: 'lamps', prefix: 'other' });
  assert.equal(differs(next, { ...base, prefix: 'other' }), true);
  assert.deepEqual(rebase(base, base, { ...base, prefix: 'other' }), { ...base, prefix: 'other' });
});

test('an edit that is the same as the new saved value is no longer an edit', () => {
  const saved = { ...base, prefix: 'other' };
  assert.equal(differs(rebase({ ...base, prefix: 'other' }, base, saved), saved), false);
});

test('a password typed for one broker is dropped when the broker changes elsewhere', () => {
  const next = rebase({ ...base, password: 'for a', prefix: 'mine' }, base, { ...base, url: 'mqtt://b' }, [...login]);
  assert.deepEqual(next, { url: 'mqtt://b', username: 'lights', password: '********', prefix: 'mine' });
});

test('text that is not a number yet is an edit', () => {
  const saved = { price: null as number | null, currency: 'EUR' };
  const draft = { price: '0.x', currency: 'EUR' };
  assert.equal(differs(draft, saved), true);
  assert.deepEqual(rebase(draft, saved, { price: 2, currency: 'USD' }), { price: '0.x', currency: 'USD' });
});
