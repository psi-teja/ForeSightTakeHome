import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { Db } from '../db/db.ts';
import { openDb } from '../db/db.ts';
import { seed } from '../db/seed.ts';
import { reconcile } from '../services/reconcile.ts';
import { createApp } from './app.ts';

// Task 3 through HTTP. "Today" is pinned so results never depend on the
// real clock. Each test starts from seed + a full reconcile, exactly as the
// server does on boot.

const TODAY = '2026-12-06';
let db: Db;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  ({ db } = openDb(':memory:'));
  seed(db);
  reconcile(db, null, TODAY, { actor: 'test', reason: 'bootstrap' });
  app = createApp(db, { today: () => TODAY });
});

const call = async (method: string, path: string, payload?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-actor': 'admin:test' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() as any };
};
const held = async (employeeId: string) => (await call('GET', `/employees/${employeeId}/assignments`)).body.map((a: any) => a.policyId);
const changeSet = (changes: any[], employeeId?: string) =>
  changes.filter((c) => !employeeId || c.employeeId === employeeId).map((c) => `${c.change}:${c.policyId}`).sort();

test('cache matches resolve(today) after bootstrap, and a second reconcile changes nothing', async () => {
  const resolved = (await call('GET', `/employees/e_arjun/policies?date=${TODAY}`)).body;
  const expected = resolved.types.flatMap((t: any) => t.assigned.map((a: any) => a.policyId)).sort();
  assert.deepEqual((await held('e_arjun')).sort(), expected);

  const again = await call('POST', '/reconcile', {});
  assert.equal(again.body.changes.length, 0);
  assert.equal(again.body.employeesChecked, 8);
});

test('relocation: moving Divya to CA swaps sick leave and adds CA meal break, with reasons, in the audit log', async () => {
  const { status, body } = await call('POST', '/employees/e_divya/changes', { effectiveFrom: TODAY, attributes: { state: 'CA' } });
  assert.equal(status, 200);
  assert.deepEqual(changeSet(body.reconciled.changes), ['added:sick_ca', 'added:tr_ca_meal', 'removed:sick_standard']);
  const removed = body.reconciled.changes.find((c: any) => c.change === 'removed');
  assert.match(removed.why, /lost to rule 'sick_ca_rule'/);

  assert.ok((await held('e_divya')).includes('sick_ca'));
  const log = (await call('GET', '/audit?entityType=assignment&entityId=e_divya:sick_standard')).body;
  assert.equal(log[0].action, 'unassigned');
  assert.match(log[0].actor, /triggered by admin:test/);
  assert.match(log[0].reason, /attributes of 'e_divya' changed/);
});

test('history is versioned, not overwritten: the past still resolves to NY', async () => {
  await call('POST', '/employees/e_divya/changes', { effectiveFrom: TODAY, attributes: { state: 'CA' } });
  const history = (await call('GET', '/employees/e_divya')).body;
  assert.deepEqual(history.versions.map((v: any) => [v.effectiveFrom, v.effectiveTo, v.attributes.state]), [
    ['2021-09-15', TODAY, 'NY'], [TODAY, null, 'CA'],
  ]);
  const past = (await call('GET', '/employees/e_divya/policies?date=2026-01-01')).body;
  assert.equal(past.context.state, 'NY');
});

test('manager change reconciles the old and new manager too', async () => {
  const { body } = await call('POST', '/employees/e_rohan/changes', { effectiveFrom: TODAY, attributes: { manager_id: 'e_gauri' } });
  assert.deepEqual(changeSet(body.reconciled.changes, 'e_divya'), ['removed:tr_manager']);
  assert.deepEqual(changeSet(body.reconciled.changes, 'e_gauri'), ['added:tr_manager']);
  assert.deepEqual(changeSet(body.reconciled.changes, 'e_rohan'), []);
});

test('manager validation: no self-management, no cycles, no unknown ids', async () => {
  assert.equal((await call('POST', '/employees/e_arjun/changes', { attributes: { manager_id: 'e_arjun' } })).status, 400);
  const cycle = await call('POST', '/employees/e_ananya/changes', { attributes: { manager_id: 'e_arjun' } });
  assert.equal(cycle.status, 400);
  assert.match(cycle.body.details[0], /cycle/);
  assert.equal((await call('POST', '/employees/e_arjun/changes', { attributes: { manager_id: 'e_ghost' } })).status, 400);
});

test('a change dated before the latest version is rejected', async () => {
  const res = await call('POST', '/employees/e_arjun/changes', { effectiveFrom: '2025-01-01', attributes: { state: 'TX' } });
  assert.equal(res.status, 400);
  assert.match(res.body.details[0], /on or after the latest change \(2026-03-01\)/);
});

test('group membership: joining and leaving it_admins grants and revokes the admin console', async () => {
  const joined = await call('POST', '/groups/it_admins/members', { employeeId: 'e_chitra' });
  assert.equal(joined.status, 201);
  assert.deepEqual(changeSet(joined.body.reconciled.changes), ['added:app_admin_console']); // already had security training via Engineering

  const left = await call('DELETE', `/groups/it_admins/members/e_gauri?date=${TODAY}`);
  assert.deepEqual(changeSet(left.body.reconciled.changes), ['removed:app_admin_console', 'removed:tr_security']);
  assert.match(left.body.reconciled.changes[0].why, /no longer matches: groups contains "it_admins"/);
});

test('rule edit reconciles only employees the old or new rule applies to', async () => {
  // CA sick leave becomes CA + NY. CA employees keep it; NY employees (Divya) gain it.
  const { body } = await call('PATCH', '/rules/sick_ca_rule', { conditions: { attr: 'state', op: 'in', value: ['CA', 'NY'] } });
  assert.deepEqual(changeSet(body.reconciled.changes), ['added:sick_ca', 'removed:sick_standard']);
  assert.equal(body.reconciled.changes[0].employeeId, 'e_divya');
  // Ananya, Arjun, Farhan, Gauri (CA) + Divya (NY): Chitra, Rohan, Harish were never looked at.
  assert.equal(body.reconciled.employeesChecked, 5);
});

test('rule impact preview shows who changes and saves nothing', async () => {
  // Raising senior PTO from 2 to 4 years: Gauri and Rohan (3 years each) drop back; Chitra (4) keeps it.
  const preview = await call('POST', '/rules/pto_2y/impact', { conditions: { attr: 'tenure_years', op: 'gte', value: 4 } });
  assert.deepEqual(preview.body.employees.map((e: any) => e.employeeId), ['e_gauri', 'e_rohan']);
  assert.deepEqual(changeSet(preview.body.employees[0].changes), ['added:pto_standard', 'removed:pto_senior']);
  assert.ok((await held('e_gauri')).includes('pto_senior'));
  assert.equal((await call('GET', '/rules/pto_2y')).body.conditions.value, 2);
});

test('impact preview for a brand-new rule', async () => {
  const preview = await call('POST', '/rules/impact', {
    id: 'app_sfdc_support', policyId: 'app_salesforce', name: 'Support: Salesforce', effectiveFrom: '2020-01-01',
    conditions: { attr: 'department', op: 'eq', value: 'Support' },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.affectedCount, 0); // nobody is in Support today (Rohan moved to Sales)
});

test('daily job: running reconcile on 2026-12-20 moves Arjun to senior PTO and ends nothing else', async () => {
  const { body } = await call('POST', '/reconcile', { date: '2026-12-20' });
  assert.deepEqual(changeSet(body.changes), ['added:pto_senior', 'removed:pto_standard']);
  assert.ok(body.changes.every((c: any) => c.employeeId === 'e_arjun'));
});

test('time-boxed rule: the 2026 wellness stipend disappears for everyone on 2027-01-01', async () => {
  const { body } = await call('POST', '/reconcile', { date: '2027-01-01' });
  const stipend = body.changes.filter((c: any) => c.policyId === 'stipend_wellness_2026');
  assert.equal(stipend.length, 8);
  assert.match(stipend[0].why, /effective 2026-01-01 to 2027-01-01, not on 2027-01-01/);
});

test('onboarding: hiring creates the employee and materializes policies; manager gains manager training', async () => {
  const res = await call('POST', '/employees', {
    id: 'e_kavya', name: 'Kavya Menon', hireDate: TODAY,
    attributes: { country: 'US', state: 'TX', employment_type: 'W2', pay_basis: 'salaried', department: 'Support', manager_id: 'e_harish' },
  });
  assert.equal(res.status, 201);
  assert.ok((await held('e_kavya')).includes('pay_biweekly'));
  assert.deepEqual(changeSet(res.body.reconciled.changes, 'e_harish'), ['added:tr_manager']);
  const assignees = (await call('GET', '/policies/tr_manager/assignees')).body.map((a: any) => a.employeeId);
  assert.ok(assignees.includes('e_harish'));
});

test('a failed write changes nothing: invalid rule edit leaves rule, cache and audit untouched', async () => {
  const auditBefore = (await call('GET', '/audit?limit=1000')).body.length;
  const res = await call('PATCH', '/rules/sick_ca_rule', { conditions: { attr: 'state', op: 'bogus', value: 'NY' } });
  assert.equal(res.status, 400);
  assert.equal((await call('GET', '/audit?limit=1000')).body.length, auditBefore);
  assert.equal((await call('GET', '/rules/sick_ca_rule')).body.conditions.value, 'CA');
});
