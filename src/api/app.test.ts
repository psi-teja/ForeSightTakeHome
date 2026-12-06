import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { openDb } from '../db/db.ts';
import { seed } from '../db/seed.ts';
import { createApp } from './app.ts';

// End-to-end through HTTP against a fresh in-memory copy of the sample data.

let app: ReturnType<typeof createApp>;
beforeEach(() => {
  const { db } = openDb(':memory:');
  seed(db);
  app = createApp(db);
});

const get = async (path: string) => {
  const res = await app.request(path);
  return { status: res.status, body: await res.json() };
};
const send = async (method: string, path: string, payload: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-actor': 'admin:test' }, body: JSON.stringify(payload) });
  return { status: res.status, body: await res.json() };
};
const assigned = (body: any, typeId: string) =>
  body.types.find((t: any) => t.policyTypeId === typeId).assigned.map((a: any) => a.policyId);

test('relocation: Arjun picks up CA sick leave and CA meal break after moving on 2026-03-01', async () => {
  const ny = (await get('/employees/e_arjun/policies?date=2026-02-28')).body;
  const ca = (await get('/employees/e_arjun/policies?date=2026-03-01')).body;
  assert.deepEqual(assigned(ny, 'time_off_sick'), ['sick_standard']);
  assert.deepEqual(assigned(ca, 'time_off_sick'), ['sick_ca']);
  assert.ok(!assigned(ny, 'training').includes('tr_ca_meal'));
  assert.ok(assigned(ca, 'training').includes('tr_ca_meal'));
});

test('tenure: Arjun moves to senior PTO on his 2-year anniversary', async () => {
  assert.deepEqual(assigned((await get('/employees/e_arjun/policies?date=2026-12-19')).body, 'time_off_vacation'), ['pto_standard']);
  assert.deepEqual(assigned((await get('/employees/e_arjun/policies?date=2026-12-20')).body, 'time_off_vacation'), ['pto_senior']);
});

test('dated group membership: admin console only while Arjun is in it_admins', async () => {
  assert.ok(assigned((await get('/employees/e_arjun/policies?date=2026-07-01')).body, 'app_access').includes('app_admin_console'));
  assert.ok(!assigned((await get('/employees/e_arjun/policies?date=2026-09-01')).body, 'app_access').includes('app_admin_console'));
});

test('org chart from manager_id history: Gauri is a manager until Rohan moves to Divya', async () => {
  const before = (await get('/employees/e_gauri/policies?date=2025-06-30')).body;
  const after = (await get('/employees/e_gauri/policies?date=2025-07-01')).body;
  assert.equal(before.context.is_manager, true);
  assert.ok(assigned(before, 'training').includes('tr_manager'));
  assert.equal(after.context.is_manager, false);
  assert.ok(!assigned(after, 'training').includes('tr_manager'));
});

test('why endpoint: Farhan is monthly via manual override; bi-weekly rule shown as overridden', async () => {
  const yes = (await get('/employees/e_farhan/policies/pay_monthly?date=2026-01-01')).body;
  assert.equal(yes.status, 'assigned');
  assert.match(yes.summary, /manual override beats rule-based assignment/);

  const no = (await get('/employees/e_farhan/policies/pay_biweekly?date=2026-01-01')).body;
  assert.equal(no.status, 'overridden');
  assert.equal(no.rules[0].ruleId, 'pay_us_biweekly');
});

test('traces are omitted by default and included with ?trace=1', async () => {
  const plain = JSON.stringify((await get('/employees/e_ananya/policies?date=2026-01-01')).body);
  const traced = JSON.stringify((await get('/employees/e_ananya/policies?date=2026-01-01&trace=1')).body);
  assert.ok(!plain.includes('"trace"'));
  assert.ok(traced.includes('"trace"'));
});

test('bulk resolve reports unknown and not-yet-employed ids separately', async () => {
  const { body } = await send('POST', '/resolve', { date: '2025-01-01', employeeIds: ['e_ananya', 'e_farhan', 'e_nobody'] });
  assert.deepEqual(body.results.map((r: any) => r.employeeId), ['e_ananya']);
  assert.deepEqual(body.notEmployed, ['e_farhan']);
  assert.deepEqual(body.unknown, ['e_nobody']);
  assert.deepEqual(body.results[0].assignments.time_off_vacation, ['pto_exec']);
  assert.deepEqual(body.results[0].gaps, []);
});

test('preview a new hire: shows policies they would get, saves nothing', async () => {
  const { status, body } = await send('POST', '/preview', {
    date: '2027-01-04',
    newHire: { name: 'New Person', hireDate: '2027-01-04' },
    changes: { attributes: { country: 'US', state: 'CA', employment_type: 'W2', pay_basis: 'hourly', department: 'Support' } },
  });
  assert.equal(status, 200);
  assert.equal(body.before, null);
  const added = body.changes.map((x: any) => x.policyId);
  for (const p of ['pay_biweekly', 'sick_ca', 'shift_us_hourly', 'k401_standard', 'tr_ca_meal']) assert.ok(added.includes(p), p);
  assert.equal((await get('/employees')).body.employees.length, 8);
});

test('preview a relocation: diff says what is added and removed, and why', async () => {
  const { body } = await send('POST', '/preview', { employeeId: 'e_divya', date: '2026-12-01', changes: { attributes: { state: 'CA' } } });
  const sick = body.changes.filter((x: any) => x.policyTypeId === 'time_off_sick');
  assert.deepEqual(sick.map((x: any) => [x.change, x.policyId]), [['added', 'sick_ca'], ['removed', 'sick_standard']]);
  assert.match(sick[1].why, /lost to rule 'sick_ca_rule'/);
});

test('preview a move to an unmapped country: pay goes monthly, missing holiday calendar is flagged as a gap', async () => {
  const { body } = await send('POST', '/preview', { employeeId: 'e_divya', date: '2026-12-01', changes: { attributes: { country: 'BR', state: null } } });
  assert.deepEqual(assigned(body.after, 'pay_schedule'), ['pay_monthly']);
  assert.equal(body.after.types.find((t: any) => t.policyTypeId === 'holiday_calendar').gap, true);
});

test('creating a rule validates input and writes an audit entry', async () => {
  const bad = await send('POST', '/rules', { id: 'bad rule', policyId: 'nope', name: '', effectiveFrom: '2026-13-01', conditions: { attr: 'x', op: 'like', value: 1 } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.details.length, 5);

  const ok = await send('POST', '/rules', {
    id: 'stipend_sales', policyId: 'stipend_eng_setup', name: 'Sales: monitor stipend', effectiveFrom: '2026-01-01',
    conditions: { attr: 'department', op: 'eq', value: 'Sales' },
  });
  assert.equal(ok.status, 201);
  assert.ok(assigned((await get('/employees/e_divya/policies?date=2026-06-01')).body, 'stipend').includes('stipend_eng_setup'));

  const log = (await get('/audit?entityType=rule&entityId=stipend_sales')).body;
  assert.equal(log[0].action, 'create');
  assert.equal(log[0].actor, 'admin:test');
});

test('editing a rule changes resolution and the audit log keeps before/after', async () => {
  const res = await send('PATCH', '/rules/pto_2y', { conditions: { attr: 'tenure_years', op: 'gte', value: 3 } });
  assert.equal(res.status, 200);
  assert.deepEqual(assigned((await get('/employees/e_gauri/policies?date=2026-01-01')).body, 'time_off_vacation'), ['pto_standard']);

  const [entry] = (await get('/audit?entityType=rule&entityId=pto_2y')).body;
  assert.equal(entry.before.conditions.value, 2);
  assert.equal(entry.after.conditions.value, 3);
});

test('error responses: bad date, unknown employee, before hire date, unknown rule', async () => {
  assert.equal((await get('/employees/e_arjun/policies?date=2026-02-30')).status, 400);
  assert.equal((await get('/employees/e_nobody/policies')).status, 404);
  assert.equal((await get('/employees/e_arjun/policies?date=2020-01-01')).status, 422);
  assert.equal((await send('PATCH', '/rules/nope', { priority: 1 })).status, 404);
});
