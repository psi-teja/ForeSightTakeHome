import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from './resolve.ts';
import type { Catalog, EmployeeSnapshot, Rule } from './types.ts';

const rule = (r: Partial<Rule> & Pick<Rule, 'id' | 'policyId'>): Rule => ({
  name: r.id, employeeId: null, conditions: { all: [] }, priority: 0,
  effectiveFrom: '2020-01-01', effectiveTo: null, ...r,
});

const baseCatalog = (rules: Rule[]): Catalog => ({
  policyTypes: [
    { id: 'pay_schedule', name: 'Pay schedule', cardinality: 'one', required: true },
    { id: 'time_off_vacation', name: 'Vacation', cardinality: 'one', required: false },
    { id: 'training', name: 'Compliance training', cardinality: 'many', required: false },
  ],
  policies: [
    { id: 'pay_monthly', policyTypeId: 'pay_schedule', name: 'Monthly' },
    { id: 'pay_biweekly', policyTypeId: 'pay_schedule', name: 'Bi-weekly' },
    { id: 'pto_standard', policyTypeId: 'time_off_vacation', name: 'Standard PTO' },
    { id: 'pto_senior', policyTypeId: 'time_off_vacation', name: 'Senior PTO' },
    { id: 'tr_harassment', policyTypeId: 'training', name: 'Harassment training' },
    { id: 'tr_ca_meal', policyTypeId: 'training', name: 'CA meal break' },
    { id: 'tr_manager', policyTypeId: 'training', name: 'Manager harassment training' },
  ],
  rules,
});

const emp = (o: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot => ({
  id: 'e1', name: 'Ada', hireDate: '2023-03-15',
  attributes: { country: 'US', state: 'CA', department: 'Engineering' },
  groups: [], directReportCount: 0, ...o,
});

const typeOf = (r: ReturnType<typeof resolve>, id: string) => r.types.find((t) => t.policyTypeId === id)!;
const assignedIds = (r: ReturnType<typeof resolve>, id: string) => typeOf(r, id).assigned.map((a) => a.policyId);

test('higher priority wins a one-cardinality conflict, and the loser is explained', () => {
  const r = resolve(emp(), baseCatalog([
    rule({ id: 'global_monthly', policyId: 'pay_monthly', priority: 0 }),
    rule({ id: 'us_biweekly', policyId: 'pay_biweekly', priority: 10, conditions: { attr: 'country', op: 'eq', value: 'US' } }),
  ]), '2025-01-01');

  const pay = typeOf(r, 'pay_schedule');
  assert.deepEqual(assignedIds(r, 'pay_schedule'), ['pay_biweekly']);
  assert.match(pay.assigned[0].why, /higher priority \(10 vs 0\)/);
  assert.equal(pay.overridden[0].rule.ruleId, 'global_monthly');
  assert.equal(pay.overridden[0].lostToRuleId, 'us_biweekly');
});

test('manual override beats a higher-priority population rule', () => {
  const r = resolve(emp(), baseCatalog([
    rule({ id: 'us_biweekly', policyId: 'pay_biweekly', priority: 1000 }),
    rule({ id: 'override_e1', policyId: 'pay_monthly', employeeId: 'e1', priority: 0 }),
  ]), '2025-01-01');

  assert.deepEqual(assignedIds(r, 'pay_schedule'), ['pay_monthly']);
  assert.match(typeOf(r, 'pay_schedule').assigned[0].why, /manual override/);
});

test("another employee's manual override is ignored entirely", () => {
  const r = resolve(emp(), baseCatalog([
    rule({ id: 'us_biweekly', policyId: 'pay_biweekly' }),
    rule({ id: 'override_e2', policyId: 'pay_monthly', employeeId: 'e2' }),
  ]), '2025-01-01');

  const pay = typeOf(r, 'pay_schedule');
  assert.deepEqual(assignedIds(r, 'pay_schedule'), ['pay_biweekly']);
  assert.equal(pay.skipped.length, 0);
  assert.equal(pay.overridden.length, 0);
});

test('equal priority: newer effective_from wins, then rule id breaks a full tie', () => {
  const newer = resolve(emp(), baseCatalog([
    rule({ id: 'a_old', policyId: 'pay_monthly', effectiveFrom: '2021-01-01' }),
    rule({ id: 'b_new', policyId: 'pay_biweekly', effectiveFrom: '2024-01-01' }),
  ]), '2025-01-01');
  assert.deepEqual(assignedIds(newer, 'pay_schedule'), ['pay_biweekly']);
  assert.match(typeOf(newer, 'pay_schedule').assigned[0].why, /newer rule/);

  const tie = resolve(emp(), baseCatalog([
    rule({ id: 'z_rule', policyId: 'pay_monthly' }),
    rule({ id: 'a_rule', policyId: 'pay_biweekly' }),
  ]), '2025-01-01');
  assert.deepEqual(assignedIds(tie, 'pay_schedule'), ['pay_biweekly']);
  assert.match(typeOf(tie, 'pay_schedule').assigned[0].why, /broken by rule id/);
});

test('result does not depend on rule order (deterministic)', () => {
  const rules = [
    rule({ id: 'r1', policyId: 'pay_monthly', priority: 5 }),
    rule({ id: 'r2', policyId: 'pay_biweekly', priority: 5 }),
    rule({ id: 'r3', policyId: 'tr_harassment' }),
    rule({ id: 'r4', policyId: 'tr_ca_meal' }),
    rule({ id: 'r5', policyId: 'pto_standard', priority: 1 }),
  ];
  const expected = resolve(emp(), baseCatalog(rules), '2025-01-01');
  for (let i = 0; i < 10; i++) {
    const shuffled = [...rules].sort(() => Math.random() - 0.5);
    assert.deepEqual(resolve(emp(), baseCatalog(shuffled), '2025-01-01'), expected);
  }
});

test('tenure crossover: senior PTO starts exactly on the 2-year anniversary', () => {
  const catalog = baseCatalog([
    rule({ id: 'pto_default', policyId: 'pto_standard', priority: 0 }),
    rule({ id: 'pto_2y', policyId: 'pto_senior', priority: 10, conditions: { attr: 'tenure_years', op: 'gte', value: 2 } }),
  ]);
  const before = resolve(emp(), catalog, '2025-03-14');
  const on = resolve(emp(), catalog, '2025-03-15');

  assert.deepEqual(assignedIds(before, 'time_off_vacation'), ['pto_standard']);
  assert.equal(typeOf(before, 'time_off_vacation').skipped[0].because, 'tenure_years ≥ 2 (is 1) ✗');
  assert.deepEqual(assignedIds(on, 'time_off_vacation'), ['pto_senior']);
});

test('effective dates are half-open: a rule ending on D does not apply on D', () => {
  const catalog = baseCatalog([
    rule({ id: 'old_pay', policyId: 'pay_monthly', priority: 10, effectiveTo: '2025-06-01' }),
    rule({ id: 'new_pay', policyId: 'pay_biweekly', priority: 0, effectiveFrom: '2025-06-01' }),
  ]);
  assert.deepEqual(assignedIds(resolve(emp(), catalog, '2025-05-31'), 'pay_schedule'), ['pay_monthly']);

  const onBoundary = resolve(emp(), catalog, '2025-06-01');
  assert.deepEqual(assignedIds(onBoundary, 'pay_schedule'), ['pay_biweekly']);
  assert.equal(typeOf(onBoundary, 'pay_schedule').skipped[0].reason, 'not_effective');
});

test('many-cardinality is a union; duplicate grants collapse with all rules listed', () => {
  const r = resolve(emp({ groups: ['eng-leads'] }), baseCatalog([
    rule({ id: 'all_harassment', policyId: 'tr_harassment' }),
    rule({ id: 'leads_harassment', policyId: 'tr_harassment', conditions: { attr: 'groups', op: 'contains', value: 'eng-leads' } }),
    rule({ id: 'ca_meal', policyId: 'tr_ca_meal', conditions: { attr: 'state', op: 'eq', value: 'CA' } }),
    rule({ id: 'ny_only', policyId: 'tr_manager', conditions: { attr: 'state', op: 'eq', value: 'NY' } }),
  ]), '2025-01-01');

  const training = typeOf(r, 'training');
  assert.deepEqual(assignedIds(r, 'training'), ['tr_ca_meal', 'tr_harassment']);
  assert.equal(training.assigned.find((a) => a.policyId === 'tr_harassment')!.grantedBy.length, 2);
  assert.equal(training.overridden.length, 0);
  assert.deepEqual(training.skipped.map((s) => s.ruleId), ['ny_only']);
});

test('org-chart condition: is_manager comes from direct reports', () => {
  const catalog = baseCatalog([
    rule({ id: 'mgr_training', policyId: 'tr_manager', conditions: { attr: 'is_manager', op: 'eq', value: true } }),
  ]);
  assert.deepEqual(assignedIds(resolve(emp({ directReportCount: 0 }), catalog, '2025-01-01'), 'training'), []);
  assert.deepEqual(assignedIds(resolve(emp({ directReportCount: 3 }), catalog, '2025-01-01'), 'training'), ['tr_manager']);
});

test('unassigned one-types are flagged; only required ones count as a gap', () => {
  const r = resolve(emp(), baseCatalog([
    rule({ id: 'ny_pay', policyId: 'pay_biweekly', conditions: { attr: 'state', op: 'eq', value: 'NY' } }),
  ]), '2025-01-01');
  assert.equal(typeOf(r, 'pay_schedule').unassigned, true);
  assert.equal(typeOf(r, 'pay_schedule').gap, true);
  assert.equal(typeOf(r, 'time_off_vacation').unassigned, true);
  assert.equal(typeOf(r, 'time_off_vacation').gap, false);
  assert.equal(typeOf(r, 'training').unassigned, false);
});

test('stored attributes cannot shadow derived ones', () => {
  const r = resolve(emp({ attributes: { tenure_years: 99, is_manager: true } }), baseCatalog([]), '2025-01-01');
  assert.equal(r.context.tenure_years, 1);
  assert.equal(r.context.is_manager, false);
});

test('resolving before the hire date is an error', () => {
  assert.throws(() => resolve(emp(), baseCatalog([]), '2023-03-14'), /not employed/);
});
