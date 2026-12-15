import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseProvider } from './run.ts';

test('a new machine with one paired provider uses it', () => {
  assert.equal(chooseProvider({ paired: ['e2b'] }), 'e2b');
  assert.equal(chooseProvider({ paired: ['instabox'] }), 'instabox');
});

test('a new machine with two paired providers is refused, and nothing defaults to InstaBox', () => {
  assert.throws(() => chooseProvider({ paired: ['instabox', 'e2b'] }), /are paired and the machine is new/);
});

test('a new machine with no paired provider is refused', () => {
  assert.throws(() => chooseProvider({ paired: [] }), /no provider is paired/);
});

test('an existing machine keeps the provider its sandbox was created with, whatever is paired', () => {
  assert.equal(chooseProvider({ known: 'e2b', paired: ['instabox', 'e2b'] }), 'e2b');
  assert.equal(chooseProvider({ known: 'instabox', paired: ['e2b'] }), 'instabox');
});
