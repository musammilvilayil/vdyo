import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFallbackVisualPlan, validateVisualPlan } from './editPlan.js';

const clips = [
  { sourceIndex: 0, durationSeconds: 12 },
  { sourceIndex: 1, durationSeconds: 20 }
];

test('fallback visual plan creates a bounded sequential edit', () => {
  const plan = buildFallbackVisualPlan({ targetDurationSeconds: 20 }, clips);
  assert.equal(plan.mode, 'fallback');
  assert.equal(plan.shots.length, 2);
  assert.equal(plan.shots[0].sourceIndex, 0);
  assert.equal(plan.shots[1].endSeconds, 10);
});

test('visual plan validation clamps ranges to source and target duration', () => {
  const plan = validateVisualPlan({ shots: [
    { sourceIndex: 0, startSeconds: -5, endSeconds: 9, purpose: 'Hook', editingNotes: 'Open' },
    { sourceIndex: 1, startSeconds: 3, endSeconds: 20, purpose: 'Story', editingNotes: 'Continue' },
    { sourceIndex: 99, startSeconds: 0, endSeconds: 3, purpose: 'Invalid', editingNotes: '' }
  ] }, clips, 15);
  assert.equal(plan.shots.length, 2);
  assert.equal(plan.shots[0].startSeconds, 0);
  assert.equal(plan.shots[1].endSeconds, 9);
});

test('visual plan validation rejects plans without usable segments', () => {
  assert.throws(() => validateVisualPlan({ shots: [
    { sourceIndex: 0, startSeconds: 11, endSeconds: 11.1, purpose: 'Tiny', editingNotes: '' }
  ] }, clips, 30), { code: 'INVALID_AI_EDIT_PLAN' });
});
