import assert from 'node:assert/strict';
import { describe as group, test } from 'node:test';
import { describe, evaluate, validateCondition } from './conditions.ts';
import { wholeMonthsBetween } from './dates.ts';

const ctx = { state: 'CA', tenure_years: 3, groups: ['eng-leads'], level: 'exec' };

group('evaluate', () => {
  test('operators', () => {
    assert.equal(evaluate({ attr: 'state', op: 'eq', value: 'CA' }, ctx).passed, true);
    assert.equal(evaluate({ attr: 'state', op: 'neq', value: 'CA' }, ctx).passed, false);
    assert.equal(evaluate({ attr: 'state', op: 'in', value: ['NY', 'CA'] }, ctx).passed, true);
    assert.equal(evaluate({ attr: 'tenure_years', op: 'gte', value: 3 }, ctx).passed, true);
    assert.equal(evaluate({ attr: 'tenure_years', op: 'gt', value: 3 }, ctx).passed, false);
    assert.equal(evaluate({ attr: 'groups', op: 'contains', value: 'eng-leads' }, ctx).passed, true);
  });

  test('numeric comparison does not coerce strings', () => {
    assert.equal(evaluate({ attr: 'tenure_years', op: 'gte', value: '2' }, ctx).passed, false);
  });

  test('missing attribute fails every check, including neq; not() inverts it', () => {
    assert.equal(evaluate({ attr: 'country', op: 'neq', value: 'US' }, ctx).passed, false);
    assert.equal(evaluate({ not: { attr: 'country', op: 'eq', value: 'US' } }, ctx).passed, true);
  });

  test('empty all matches everyone, empty any matches no one', () => {
    assert.equal(evaluate({ all: [] }, ctx).passed, true);
    assert.equal(evaluate({ any: [] }, ctx).passed, false);
  });

  test('trace records actual values and renders readably', () => {
    const t = evaluate({ all: [{ attr: 'state', op: 'eq', value: 'CA' }, { attr: 'tenure_years', op: 'gte', value: 5 }] }, ctx);
    assert.equal(t.passed, false);
    assert.equal(describe(t), '(state = "CA" (is "CA") ✓ AND tenure_years ≥ 5 (is 3) ✗)');
  });
});

group('validateCondition', () => {
  test('accepts valid nested conditions', () => {
    assert.deepEqual(validateCondition({ any: [{ attr: 'a', op: 'eq', value: 1 }, { not: { attr: 'b', op: 'in', value: [1] } }] }), []);
  });

  test('reports precise paths for bad input', () => {
    assert.deepEqual(validateCondition({ all: [{ attr: 'a', op: 'like', value: 1 }] }), [
      'conditions.all[0].op: must be one of eq, neq, in, contains, gte, gt, lte, lt',
    ]);
    assert.deepEqual(validateCondition({ attr: 'a', op: 'in', value: 'x' }), ["conditions.value: 'in' needs an array"]);
    assert.deepEqual(validateCondition({ all: [], any: [] }), ["conditions: 'all' must be the only key"]);
  });
});

group('wholeMonthsBetween (tenure)', () => {
  test('anniversary counts on the same day-of-month, not the day before', () => {
    assert.equal(wholeMonthsBetween('2023-03-15', '2025-03-14'), 23);
    assert.equal(wholeMonthsBetween('2023-03-15', '2025-03-15'), 24);
  });

  test('Feb 29 hire completes the year on Mar 1 in a non-leap year', () => {
    assert.equal(wholeMonthsBetween('2024-02-29', '2025-02-28'), 11);
    assert.equal(wholeMonthsBetween('2024-02-29', '2025-03-01'), 12);
  });
});
