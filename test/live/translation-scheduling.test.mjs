import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');

function loadCandidatePicker() {
  const start = contentSrc.indexOf('function pickTranslationCandidateIndices(');
  const end = contentSrc.indexOf('function findActive(');
  assert.ok(start > 0 && end > start, 'Could not locate pickTranslationCandidateIndices in content.js');
  const ctx = vm.createContext({});
  vm.runInContext(contentSrc.slice(start, end), ctx, { filename: 'content-scheduler.js' });
  return ctx.pickTranslationCandidateIndices;
}

test('prioritizes active window, then visible right-panel rows, then full-list backfill', () => {
  const pick = loadCandidatePicker();
  const order = Array.from(pick(2, { start: 1, end: 12 }, 20));
  // Active window first: 2, 3, 4, 5
  assert.deepEqual(order.slice(0, 4), [2, 3, 4, 5]);
  // Visible rows follow without duplicates
  assert.deepEqual(order.slice(4, 12), [1, 6, 7, 8, 9, 10, 11, 12]);
  // Backfill covers all remaining sentences (lower half + before active)
  assert.equal(order.length, 20);
  assert.equal(new Set(order).size, 20);
  assert.ok(order.indexOf(19) > order.indexOf(12));
  assert.equal(order[order.length - 1], 0);
});

test('handles negative active index and null visible range cleanly', () => {
  const pick = loadCandidatePicker();
  const order = Array.from(pick(-1, null, 6));
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(Array.from(pick(0, null, 0)), []);
});

test('translateSentence updates right-panel row and guards against stale generation', () => {
  assert.ok(contentSrc.includes('if (myGen !== translationGen) return;'));
  assert.ok(contentSrc.includes('updateItemTranslation(idx);'));
  assert.ok(contentSrc.includes('refreshVisibleTranslations();'));
  assert.ok(contentSrc.includes('const MAX_INFLIGHT_TRANSLATIONS = 3;'));
});
