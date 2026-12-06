import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  auditText, beatReason, changeReason, compareTypes, conditionText, diffAssigned, effectiveText, predicateText, traceChecks,
} from '../../public/assets/format.js';
import { evaluate } from '../engine/conditions.ts';
import { resolve } from '../engine/resolve.ts';
import type { Catalog, EmployeeSnapshot } from '../engine/types.ts';

// The UI's plain-language layer, fed with real engine output so a change
// in the engine's shapes breaks a test instead of silently showing wrong
// text on screen.

const names: Record<string, string> = { e_ananya: 'Ananya Iyer', e_arjun: 'Arjun Mehta' };
const catalog: Catalog = {
  policyTypes: [{ id: 'sick', name: 'Sick leave', cardinality: 'one', required: true }],
  policies: [
    { id: 'sick_standard', policyTypeId: 'sick', name: 'Standard sick leave' },
    { id: 'sick_ca', policyTypeId: 'sick', name: 'California sick leave' },
  ],
  rules: [
    { id: 'sick_default', policyId: 'sick_standard', name: 'Everyone: standard', employeeId: null, conditions: { all: [] }, priority: 0, effectiveFrom: '2020-01-01', effectiveTo: null },
    { id: 'sick_ca_rule', policyId: 'sick_ca', name: 'California: CA sick leave', employeeId: null, conditions: { attr: 'state', op: 'eq', value: 'CA' }, priority: 10, effectiveFrom: '2020-01-01', effectiveTo: null },
  ],
};
const ctx = {
  employeeName: (id: string) => names[id] ?? id,
  groupName: (id: string) => (id === 'it_admins' ? 'IT admins' : id),
  policyName: (id: string) => catalog.policies.find((p) => p.id === id)?.name ?? id,
  ruleById: (id: string) => catalog.rules.find((r) => r.id === id),
};
const arjun = (state: string): EmployeeSnapshot => ({
  id: 'e_arjun', name: 'Arjun', hireDate: '2024-12-20', attributes: { country: 'US', state }, groups: [], directReportCount: 0,
});

test('predicates read as plain sentences', () => {
  assert.equal(predicateText({ attr: 'state', op: 'eq', value: 'CA' }, ctx), 'State / region is California');
  assert.equal(predicateText({ attr: 'tenure_years', op: 'gte', value: 2 }, ctx), 'Worked here 2+ years');
  assert.equal(predicateText({ attr: 'groups', op: 'contains', value: 'it_admins' }, ctx), 'In the “IT admins” group');
  assert.equal(predicateText({ attr: 'is_manager', op: 'eq', value: true }, ctx), 'Manages people');
  assert.equal(predicateText({ attr: 'country', op: 'in', value: ['US', 'GB'] }, ctx), 'Country is United States or United Kingdom');
  assert.equal(predicateText({ attr: 'manager_id', op: 'eq', value: 'e_ananya' }, ctx), 'Manager is Ananya Iyer');
});

test('nested conditions get parentheses only where needed', () => {
  assert.equal(conditionText({ all: [] }, ctx), 'Everyone');
  assert.equal(
    conditionText({ all: [{ attr: 'country', op: 'eq', value: 'US' }, { any: [{ attr: 'department', op: 'eq', value: 'Sales' }, { attr: 'department', op: 'eq', value: 'IT' }] }] }, ctx),
    'Country is United States and (Department is Sales or Department is IT)',
  );
});

test('trace checks use the engine trace fields (expected/actual), not the rule shape', () => {
  const trace = evaluate({ all: [{ attr: 'state', op: 'eq', value: 'CA' }, { attr: 'tenure_years', op: 'gte', value: 5 }] }, { state: 'CA', tenure_years: 1 });
  assert.deepEqual(traceChecks(trace, ctx), [
    { text: 'State / region is California', actual: 'California', passed: true },
    { text: 'Worked here 5+ years', actual: '1 year', passed: false },
  ]);
});

test('change reasons for a relocation, from real resolutions', () => {
  const before = resolve(arjun('NY'), catalog, '2026-03-01');
  const after = resolve(arjun('CA'), catalog, '2026-03-01');
  const changes = diffAssigned(before, after);
  assert.deepEqual(changes.map((c: any) => `${c.change}:${c.policyId}`), ['added:sick_ca', 'removed:sick_standard']);
  assert.equal(changeReason(changes[0], before, after, ctx), 'because State / region is California');
  assert.equal(changeReason(changes[1], before, after, ctx), 'replaced by California sick leave (it is ranked higher)');

  // And back again: the CA rule now fails, so the reason names the failed check.
  const back = diffAssigned(after, before).find((c: any) => c.change === 'removed');
  assert.equal(changeReason(back, after, before, ctx), 'no longer qualifies: State / region is California (is New York)');
});

test('beat reasons follow the engine order', () => {
  const hit = { manual: false, priority: 0, effectiveFrom: '2020-01-01' };
  assert.equal(beatReason({ ...hit, manual: true }, hit), 'manual overrides always win');
  assert.equal(beatReason({ ...hit, priority: 10 }, hit), 'it is ranked higher');
  assert.equal(beatReason({ ...hit, effectiveFrom: '2024-01-01' }, hit), 'it is the more recent rule');
});

test('rule dates read as last days, not exclusive ends', () => {
  const r = { effectiveFrom: '2026-01-01', effectiveTo: '2027-01-01' };
  assert.equal(effectiveText(r, '2026-06-01'), 'Until 31 Dec 2026');
  assert.equal(effectiveText(r, '2027-02-01'), 'Ended 31 Dec 2026');
  assert.equal(effectiveText(r, '2025-06-01'), 'Starts 1 Jan 2026');
});

test('audit entries become sentences', () => {
  const entry = { actor: 'admin:demo', entityType: 'employee', entityId: 'e_arjun', action: 'update', before: { state: 'NY' }, after: { state: 'CA' }, reason: 'attributes changed effective 2026-03-01' };
  assert.deepEqual(auditText(entry, ctx), { title: 'Admin (demo) updated Arjun Mehta', details: ['State / region: New York → California', 'Effective 1 Mar 2026'] });
  const auto = { actor: 'system:reconcile (triggered by admin:demo)', entityType: 'assignment', entityId: 'e_arjun:sick_ca', action: 'assigned', before: null, after: {}, reason: "rule 'sick_ca_rule' updated" };
  assert.deepEqual(auditText(auto, ctx), { title: 'Arjun Mehta now gets California sick leave', details: ['Because the rule “California: CA sick leave” was updated'] });
});

test('policy types sort required singles first, then optional singles, then multiples', () => {
  const types = [
    { name: 'Training', cardinality: 'many', required: false },
    { name: 'Shift policy', cardinality: 'one', required: false },
    { name: 'Pay schedule', cardinality: 'one', required: true },
  ].sort(compareTypes);
  assert.deepEqual(types.map((t) => t.name), ['Pay schedule', 'Shift policy', 'Training']);
});
