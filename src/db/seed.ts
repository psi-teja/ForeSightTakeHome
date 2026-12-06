import type { Condition } from '../engine/types.ts';
import { tx, type Db } from './db.ts';

// Sample company. Each employee exists to demonstrate something:
//   ananya  exec, 7y tenure            -> exec PTO wins over senior PTO; 6% 401k
//   arjun   NY -> CA on 2026-03-01      -> CA sick + CA meal break appear; hits
//           2y tenure on 2026-12-20        senior PTO; temp it-admins group mid-2026
//   chitra  India                       -> global monthly pay, IN holidays, no 401k
//   divya   5y on 2026-09-15            -> 401k match 4% -> 6%; manager of rohan
//           (from 2025-07-01)              -> manager training
//   rohan   hourly, Support -> Sales    -> shift policy; Slack->Salesforce access;
//           and new manager 2025-07-01     gauri stops being a manager that day
//   farhan  contractor                  -> manual override: monthly pay
//   gauri   IT, it-admins group         -> admin console + security training
//   harish  UK                          -> GB holidays, global monthly pay

const policyTypes = [
  ['pay_schedule', 'Pay schedule', 'one', 1],
  ['holiday_calendar', 'Holiday calendar', 'one', 1],
  ['time_off_vacation', 'Vacation', 'one', 1],
  ['time_off_sick', 'Sick leave', 'one', 1],
  ['shift_policy', 'Shift policy', 'one', 0],
  ['retirement_401k', '401(k) plan', 'one', 0],
  ['app_access', 'Application access', 'many', 0],
  ['training', 'Compliance training', 'many', 0],
  ['stipend', 'Stipends', 'many', 0],
] as const;

const policies: [string, string, string, object][] = [
  ['pay_monthly', 'pay_schedule', 'Monthly', { periodsPerYear: 12 }],
  ['pay_biweekly', 'pay_schedule', 'Bi-weekly', { periodsPerYear: 26 }],
  ['hol_us', 'holiday_calendar', 'US holidays', { country: 'US' }],
  ['hol_in', 'holiday_calendar', 'India holidays', { country: 'IN' }],
  ['hol_gb', 'holiday_calendar', 'UK bank holidays', { country: 'GB' }],
  ['pto_standard', 'time_off_vacation', 'Standard PTO (15 days)', { daysPerYear: 15 }],
  ['pto_senior', 'time_off_vacation', 'Senior PTO (20 days)', { daysPerYear: 20 }],
  ['pto_exec', 'time_off_vacation', 'Executive PTO (unlimited)', { daysPerYear: null }],
  ['sick_standard', 'time_off_sick', 'Standard sick leave (5 days)', { daysPerYear: 5 }],
  ['sick_ca', 'time_off_sick', 'California sick leave (40 hours)', { hoursPerYear: 40 }],
  ['shift_us_hourly', 'shift_policy', 'US hourly overtime & clock-in', { overtimeAfterHours: 40 }],
  ['k401_standard', 'retirement_401k', '401(k) with 4% match', { matchPercent: 4 }],
  ['k401_tenure5', 'retirement_401k', '401(k) with 6% match', { matchPercent: 6 }],
  ['app_slack', 'app_access', 'Slack', {}],
  ['app_github', 'app_access', 'GitHub', {}],
  ['app_salesforce', 'app_access', 'Salesforce', {}],
  ['app_admin_console', 'app_access', 'IT admin console', {}],
  ['tr_harassment', 'training', 'Workplace harassment training', {}],
  ['tr_ca_meal', 'training', 'California meal break policy', {}],
  ['tr_manager', 'training', 'Manager harassment training', {}],
  ['tr_security', 'training', 'Security training', {}],
  ['stipend_eng_setup', 'stipend', 'Monitor & keyboard stipend', { amountUsd: 500 }],
  ['stipend_wellness_2026', 'stipend', '2026 wellness stipend', { amountUsd: 300 }],
];

const eq = (attr: string, value: unknown): Condition => ({ attr, op: 'eq', value });
const all = (...c: Condition[]): Condition => ({ all: c });
const usW2 = [eq('country', 'US'), eq('employment_type', 'W2')];

// [id, policy, name, conditions, priority, employeeId, from, to]
const rules: [string, string, string, Condition, number, string | null, string, string | null][] = [
  ['pay_global_monthly', 'pay_monthly', 'Everyone: monthly pay', all(), 0, null, '2019-01-01', null],
  ['pay_us_biweekly', 'pay_biweekly', 'US employees: bi-weekly pay', eq('country', 'US'), 10, null, '2019-01-01', null],
  ['pay_override_farhan', 'pay_monthly', 'Farhan (contractor): always monthly', all(), 0, 'e_farhan', '2025-02-01', null],

  ['hol_us_rule', 'hol_us', 'US-based: US holidays', eq('country', 'US'), 0, null, '2019-01-01', null],
  ['hol_in_rule', 'hol_in', 'India-based: India holidays', eq('country', 'IN'), 0, null, '2019-01-01', null],
  ['hol_gb_rule', 'hol_gb', 'UK-based: UK bank holidays', eq('country', 'GB'), 0, null, '2019-01-01', null],

  ['pto_default', 'pto_standard', 'Everyone: standard PTO', all(), 0, null, '2019-01-01', null],
  ['pto_2y', 'pto_senior', '2+ years tenure: senior PTO', { attr: 'tenure_years', op: 'gte', value: 2 }, 10, null, '2019-01-01', null],
  ['pto_exec_rule', 'pto_exec', 'Executives: unlimited PTO', eq('level', 'exec'), 20, null, '2019-01-01', null],

  ['sick_default', 'sick_standard', 'Everyone: standard sick leave', all(), 0, null, '2019-01-01', null],
  ['sick_ca_rule', 'sick_ca', 'California-based: CA sick leave', eq('state', 'CA'), 10, null, '2019-01-01', null],

  ['shift_us_hourly_rule', 'shift_us_hourly', 'Hourly US W-2: shift tracking', all(...usW2, eq('pay_basis', 'hourly')), 0, null, '2019-01-01', null],

  ['k401_std_rule', 'k401_standard', 'US W-2: 401(k) 4% match', all(...usW2), 0, null, '2019-01-01', null],
  ['k401_5y_rule', 'k401_tenure5', 'US W-2, 5+ years: 401(k) 6% match',
    all(...usW2, { attr: 'tenure_years', op: 'gte', value: 5 }), 10, null, '2019-01-01', null],

  ['app_slack_all', 'app_slack', 'Everyone: Slack', all(), 0, null, '2019-01-01', null],
  ['app_github_eng', 'app_github', 'Engineering: GitHub', eq('department', 'Engineering'), 0, null, '2019-01-01', null],
  ['app_sfdc_sales', 'app_salesforce', 'Sales: Salesforce', eq('department', 'Sales'), 0, null, '2019-01-01', null],
  ['app_admin_it', 'app_admin_console', 'IT admins group: admin console', { attr: 'groups', op: 'contains', value: 'it_admins' }, 0, null, '2019-01-01', null],

  ['tr_harassment_all', 'tr_harassment', 'Everyone: harassment training', all(), 0, null, '2019-01-01', null],
  ['tr_ca_meal_rule', 'tr_ca_meal', 'California-based: meal break policy', eq('state', 'CA'), 0, null, '2019-01-01', null],
  ['tr_manager_rule', 'tr_manager', 'Managers: extra harassment training', eq('is_manager', true), 0, null, '2019-01-01', null],
  ['tr_security_rule', 'tr_security', 'Engineering or IT admins: security training',
    { any: [eq('department', 'Engineering'), { attr: 'groups', op: 'contains', value: 'it_admins' }] }, 0, null, '2019-01-01', null],

  ['stipend_eng_rule', 'stipend_eng_setup', 'Engineering: monitor & keyboard', eq('department', 'Engineering'), 0, null, '2019-01-01', null],
  ['stipend_wellness_rule', 'stipend_wellness_2026', 'Everyone, 2026 only: wellness stipend', all(), 0, null, '2026-01-01', '2027-01-01'],
];

const base = { country: 'US', employment_type: 'W2', pay_basis: 'salaried', level: 'ic' };

const employees: { id: string; name: string; hireDate: string; versions: [string, string | null, object][] }[] = [
  { id: 'e_ananya', name: 'Ananya Iyer', hireDate: '2019-02-01', versions: [
    ['2019-02-01', null, { ...base, department: 'Engineering', title: 'CTO', level: 'exec', state: 'CA' }],
  ] },
  { id: 'e_arjun', name: 'Arjun Mehta', hireDate: '2024-12-20', versions: [
    ['2024-12-20', '2026-03-01', { ...base, department: 'Engineering', title: 'Software Engineer', state: 'NY', manager_id: 'e_ananya' }],
    ['2026-03-01', null, { ...base, department: 'Engineering', title: 'Software Engineer', state: 'CA', manager_id: 'e_ananya' }],
  ] },
  { id: 'e_chitra', name: 'Chitra Rao', hireDate: '2022-06-01', versions: [
    ['2022-06-01', null, { ...base, country: 'IN', state: 'KA', employment_type: 'employee', department: 'Engineering', title: 'Senior Engineer', manager_id: 'e_ananya' }],
  ] },
  { id: 'e_divya', name: 'Divya Nair', hireDate: '2021-09-15', versions: [
    ['2021-09-15', null, { ...base, department: 'Sales', title: 'Sales Manager', level: 'manager', state: 'NY', manager_id: 'e_ananya' }],
  ] },
  { id: 'e_rohan', name: 'Rohan Verma', hireDate: '2023-05-01', versions: [
    ['2023-05-01', '2025-07-01', { ...base, pay_basis: 'hourly', department: 'Support', title: 'Support Specialist', state: 'TX', manager_id: 'e_gauri' }],
    ['2025-07-01', null, { ...base, pay_basis: 'hourly', department: 'Sales', title: 'Sales Associate', state: 'TX', manager_id: 'e_divya' }],
  ] },
  { id: 'e_farhan', name: 'Farhan Qureshi', hireDate: '2025-02-01', versions: [
    ['2025-02-01', null, { ...base, employment_type: 'contractor', pay_basis: 'hourly', department: 'Engineering', title: 'Contract Engineer', state: 'CA', manager_id: 'e_ananya' }],
  ] },
  { id: 'e_gauri', name: 'Gauri Joshi', hireDate: '2023-01-10', versions: [
    ['2023-01-10', null, { ...base, department: 'IT', title: 'IT Lead', state: 'CA', manager_id: 'e_ananya' }],
  ] },
  { id: 'e_harish', name: 'Harish Reddy', hireDate: '2020-04-01', versions: [
    ['2020-04-01', null, { ...base, country: 'GB', employment_type: 'employee', department: 'Engineering', title: 'Staff Engineer', manager_id: 'e_ananya' }],
  ] },
];

const groups = [['it_admins', 'IT admins']] as const;
const memberships: [string, string, string, string | null][] = [
  ['it_admins', 'e_gauri', '2023-01-10', null],
  ['it_admins', 'e_arjun', '2026-06-01', '2026-09-01'], // temporary on-call admin
];

export function seed(db: Db): void {
  tx(db, () => {
    const run = (sql: string, rows: readonly (readonly unknown[])[]) => {
      const stmt = db.prepare(sql);
      for (const r of rows) stmt.run(...(r as never[]));
    };
    run('INSERT INTO policy_type (id, name, cardinality, required) VALUES (?, ?, ?, ?)', policyTypes);
    run('INSERT INTO policy (id, policy_type_id, name, config) VALUES (?, ?, ?, ?)', policies.map(([id, t, n, c]) => [id, t, n, JSON.stringify(c)]));
    run('INSERT INTO employee (id, name, hire_date) VALUES (?, ?, ?)', employees.map((e) => [e.id, e.name, e.hireDate]));
    run('INSERT INTO employee_version (employee_id, effective_from, effective_to, attributes) VALUES (?, ?, ?, ?)',
      employees.flatMap((e) => e.versions.map(([from, to, attrs]) => [e.id, from, to, JSON.stringify(attrs)])));
    run('INSERT INTO employee_group (id, name) VALUES (?, ?)', groups);
    run('INSERT INTO group_membership (group_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, ?)', memberships);
    run('INSERT INTO rule (id, policy_id, name, conditions, priority, employee_id, effective_from, effective_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      rules.map(([id, p, n, c, pr, emp, from, to]) => [id, p, n, JSON.stringify(c), pr, emp, from, to]));
    db.prepare("INSERT INTO audit_log (actor, entity_type, entity_id, action, reason) VALUES ('system:seed', 'rule', '*', 'create', 'sample data loaded')").run();
  });
}
