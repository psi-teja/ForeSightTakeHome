import { validateCondition } from '../engine/conditions.ts';
import { isIsoDate } from '../engine/dates.ts';
import type { Catalog, Condition, EmployeeSnapshot, Policy, PolicyType, Rule } from '../engine/types.ts';
import { tx, type Db } from './db.ts';

// The only module that knows SQL. It turns rows into the engine's plain
// shapes, and owns every date-range query so "effective on D" is written
// in exactly one place.

type Row = Record<string, unknown>;
const json = (s: unknown) => JSON.parse(s as string);
/** Half-open effective-range predicate; binds the date twice. */
const EFFECTIVE = 'effective_from <= ? AND (effective_to IS NULL OR effective_to > ?)';

// ---------------------------------------------------------------- catalog

export function loadCatalog(db: Db): Catalog {
  const policyTypes = db.prepare('SELECT * FROM policy_type ORDER BY id').all().map((r): PolicyType => ({
    id: r.id as string, name: r.name as string, cardinality: r.cardinality as PolicyType['cardinality'], required: r.required === 1,
  }));
  const policies = db.prepare('SELECT * FROM policy ORDER BY id').all().map((r): Policy => ({
    id: r.id as string, policyTypeId: r.policy_type_id as string, name: r.name as string,
  }));
  const rules = db.prepare('SELECT * FROM rule ORDER BY id').all().map(ruleFromRow);
  return { policyTypes, policies, rules };
}

export function listPolicyTypes(db: Db) {
  const policies = db.prepare('SELECT * FROM policy ORDER BY id').all();
  return db.prepare('SELECT * FROM policy_type ORDER BY id').all().map((t) => ({
    id: t.id, name: t.name, cardinality: t.cardinality, required: t.required === 1,
    policies: policies.filter((p) => p.policy_type_id === t.id).map((p) => ({ id: p.id, name: p.name, config: json(p.config) })),
  }));
}

function ruleFromRow(r: Row): Rule & { createdAt: string; updatedAt: string } {
  return {
    id: r.id as string,
    policyId: r.policy_id as string,
    name: r.name as string,
    employeeId: (r.employee_id as string | null) ?? null,
    conditions: json(r.conditions) as Condition,
    priority: r.priority as number,
    effectiveFrom: r.effective_from as string,
    effectiveTo: (r.effective_to as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

// -------------------------------------------------------------- employees

export interface SnapshotLoad {
  snapshots: EmployeeSnapshot[];
  /** Exists, but has no attribute version on the date (not hired yet / gone). */
  notEmployed: string[];
  unknown: string[];
}

/**
 * Builds snapshots for many employees in four queries total, whatever the
 * count, by passing the id list as one JSON parameter (json_each). ids =
 * null means everyone.
 */
export function loadSnapshots(db: Db, ids: string[] | null, date: string): SnapshotLoad {
  const idsJson = ids === null ? null : JSON.stringify(ids);
  const employees = db.prepare(
    'SELECT id, name, hire_date FROM employee WHERE ?1 IS NULL OR id IN (SELECT value FROM json_each(?1)) ORDER BY id',
  ).all(idsJson);
  const found = employees.map((e) => e.id as string);
  const foundJson = JSON.stringify(found);

  const versions = new Map(db.prepare(
    `SELECT employee_id, attributes FROM employee_version
     WHERE ${EFFECTIVE} AND employee_id IN (SELECT value FROM json_each(?))`,
  ).all(date, date, foundJson).map((r) => [r.employee_id as string, json(r.attributes)]));

  const groups = new Map<string, string[]>();
  for (const r of db.prepare(
    `SELECT employee_id, group_id FROM group_membership
     WHERE ${EFFECTIVE} AND employee_id IN (SELECT value FROM json_each(?))`,
  ).all(date, date, foundJson)) {
    const list = groups.get(r.employee_id as string) ?? [];
    list.push(r.group_id as string);
    groups.set(r.employee_id as string, list);
  }

  const reports = new Map(db.prepare(
    `SELECT json_extract(attributes, '$.manager_id') AS manager_id, count(*) AS n FROM employee_version
     WHERE ${EFFECTIVE} AND json_extract(attributes, '$.manager_id') IN (SELECT value FROM json_each(?))
     GROUP BY 1`,
  ).all(date, date, foundJson).map((r) => [r.manager_id as string, r.n as number]));

  const result: SnapshotLoad = { snapshots: [], notEmployed: [], unknown: ids?.filter((id) => !found.includes(id)) ?? [] };
  for (const e of employees) {
    const id = e.id as string;
    const attributes = versions.get(id);
    if (!attributes || date < (e.hire_date as string)) { result.notEmployed.push(id); continue; }
    result.snapshots.push({
      id, name: e.name as string, hireDate: e.hire_date as string, attributes,
      groups: groups.get(id) ?? [], directReportCount: reports.get(id) ?? 0,
    });
  }
  return result;
}

export function getEmployeeHistory(db: Db, id: string) {
  const e = db.prepare('SELECT * FROM employee WHERE id = ?').get(id);
  if (!e) return null;
  return {
    id: e.id, name: e.name, hireDate: e.hire_date,
    versions: db.prepare('SELECT * FROM employee_version WHERE employee_id = ? ORDER BY effective_from').all(id)
      .map((v) => ({ effectiveFrom: v.effective_from, effectiveTo: v.effective_to, attributes: json(v.attributes) })),
    groups: db.prepare('SELECT * FROM group_membership WHERE employee_id = ? ORDER BY effective_from').all(id)
      .map((g) => ({ groupId: g.group_id, effectiveFrom: g.effective_from, effectiveTo: g.effective_to })),
  };
}

export function allEmployeeIds(db: Db): string[] {
  return db.prepare('SELECT id FROM employee ORDER BY id').all().map((r) => r.id as string);
}

export interface NewEmployee {
  id: string;
  name: string;
  hireDate: string;
  attributes: Record<string, unknown>;
  groups?: string[];
}

export function createEmployee(db: Db, e: NewEmployee, actor: string): void {
  const errors: string[] = [];
  if (typeof e.id !== 'string' || !/^[a-z0-9_]+$/.test(e.id)) errors.push('id: lowercase letters, digits and _ only');
  if (typeof e.name !== 'string' || e.name.trim() === '') errors.push('name: required');
  if (typeof e.hireDate !== 'string' || !isIsoDate(e.hireDate)) errors.push('hireDate: YYYY-MM-DD required');
  if (typeof e.attributes !== 'object' || e.attributes === null || Array.isArray(e.attributes)) errors.push('attributes: must be an object');
  for (const g of e.groups ?? []) if (!db.prepare('SELECT 1 FROM employee_group WHERE id = ?').get(g)) errors.push(`groups: unknown group '${g}'`);
  if (errors.length) throw new ValidationError(errors);
  validateManager(db, e.id, e.attributes.manager_id);

  tx(db, () => {
    if (db.prepare('SELECT 1 FROM employee WHERE id = ?').get(e.id)) throw new ValidationError([`id: employee '${e.id}' already exists`]);
    db.prepare('INSERT INTO employee (id, name, hire_date) VALUES (?, ?, ?)').run(e.id, e.name, e.hireDate);
    db.prepare('INSERT INTO employee_version (employee_id, effective_from, effective_to, attributes) VALUES (?, ?, NULL, ?)')
      .run(e.id, e.hireDate, JSON.stringify(e.attributes));
    for (const g of e.groups ?? []) {
      db.prepare('INSERT INTO group_membership (group_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, NULL)').run(g, e.id, e.hireDate);
    }
    audit(db, { actor, entityType: 'employee', entityId: e.id, action: 'create', before: null, after: e });
  });
}

/** manager_id must name another existing employee and must not create a reporting cycle. */
function validateManager(db: Db, employeeId: string, managerId: unknown): void {
  if (managerId === undefined || managerId === null) return;
  if (typeof managerId !== 'string') throw new ValidationError(['attributes.manager_id: must be an employee id']);
  if (managerId === employeeId) throw new ValidationError(['attributes.manager_id: an employee cannot manage themselves']);
  if (!db.prepare('SELECT 1 FROM employee WHERE id = ?').get(managerId)) {
    throw new ValidationError([`attributes.manager_id: unknown employee '${managerId}'`]);
  }
  // Walk up the chain using each person's latest version.
  const latestManager = db.prepare(
    `SELECT json_extract(attributes, '$.manager_id') AS m FROM employee_version
     WHERE employee_id = ? ORDER BY effective_from DESC LIMIT 1`,
  );
  const seen = new Set<string>();
  for (let cur: string | null = managerId; cur !== null; ) {
    if (cur === employeeId) throw new ValidationError([`attributes.manager_id: '${managerId}' reports up to '${employeeId}', which would create a cycle`]);
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = (latestManager.get(cur)?.m as string | null | undefined) ?? null;
  }
}

/**
 * Records an attribute change effective from a date by closing the latest
 * version and opening a new one (same date: corrected in place). Only the
 * keys in `patch` change; null removes a key.
 *
 * Prototype limit: a change must not predate the latest version. Rewriting
 * the middle of history would also need the patch carried into every later
 * version, which is out of scope here.
 */
export function applyAttributeChange(
  db: Db, employeeId: string, effectiveFrom: string, patch: Record<string, unknown>, actor: string,
): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  if (!isIsoDate(effectiveFrom)) throw new ValidationError(['effectiveFrom: YYYY-MM-DD required']);
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch) || Object.keys(patch).length === 0) {
    throw new ValidationError(['attributes: a non-empty object of changes is required']);
  }
  return tx(db, () => {
    const latest = db.prepare('SELECT * FROM employee_version WHERE employee_id = ? ORDER BY effective_from DESC LIMIT 1').get(employeeId);
    if (!latest) return null;
    if (effectiveFrom < (latest.effective_from as string)) {
      throw new ValidationError([`effectiveFrom: must be on or after the latest change (${latest.effective_from})`]);
    }
    if (latest.effective_to !== null) throw new ValidationError(['employee has no open version (terminated)']);

    const before = json(latest.attributes) as Record<string, unknown>;
    const after = { ...before };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete after[k];
      else after[k] = v;
    }
    if ('manager_id' in patch) validateManager(db, employeeId, patch.manager_id);

    if (effectiveFrom === latest.effective_from) {
      db.prepare('UPDATE employee_version SET attributes = ? WHERE employee_id = ? AND effective_from = ?')
        .run(JSON.stringify(after), employeeId, effectiveFrom);
    } else {
      db.prepare('UPDATE employee_version SET effective_to = ? WHERE employee_id = ? AND effective_from = ?')
        .run(effectiveFrom, employeeId, latest.effective_from as string);
      db.prepare('INSERT INTO employee_version (employee_id, effective_from, effective_to, attributes) VALUES (?, ?, NULL, ?)')
        .run(employeeId, effectiveFrom, JSON.stringify(after));
    }
    audit(db, { actor, entityType: 'employee', entityId: employeeId, action: 'update', before, after, reason: `attributes changed effective ${effectiveFrom}` });
    return { before, after };
  });
}

// ----------------------------------------------------------------- groups

export function listGroups(db: Db) {
  return db.prepare('SELECT id, name FROM employee_group ORDER BY name').all().map((g) => ({ id: g.id as string, name: g.name as string }));
}

export function addMembership(db: Db, groupId: string, employeeId: string, effectiveFrom: string, actor: string): void {
  if (!isIsoDate(effectiveFrom)) throw new ValidationError(['effectiveFrom: YYYY-MM-DD required']);
  if (!db.prepare('SELECT 1 FROM employee_group WHERE id = ?').get(groupId)) throw new ValidationError([`groupId: unknown group '${groupId}'`]);
  if (!db.prepare('SELECT 1 FROM employee WHERE id = ?').get(employeeId)) throw new ValidationError([`employeeId: unknown employee '${employeeId}'`]);
  tx(db, () => {
    const overlap = db.prepare(
      `SELECT 1 FROM group_membership WHERE group_id = ? AND employee_id = ?
       AND (effective_to IS NULL OR effective_to > ?)`,
    ).get(groupId, employeeId, effectiveFrom);
    if (overlap) throw new ValidationError([`${employeeId} is already a member of ${groupId} on or after ${effectiveFrom}`]);
    db.prepare('INSERT INTO group_membership (group_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, NULL)')
      .run(groupId, employeeId, effectiveFrom);
    audit(db, { actor, entityType: 'group_membership', entityId: `${groupId}:${employeeId}`, action: 'create', before: null, after: { groupId, employeeId, effectiveFrom } });
  });
}

/** Ends the open membership on `effectiveTo` (exclusive: not a member from that day). */
export function endMembership(db: Db, groupId: string, employeeId: string, effectiveTo: string, actor: string): boolean {
  if (!isIsoDate(effectiveTo)) throw new ValidationError(['date: YYYY-MM-DD required']);
  return tx(db, () => {
    const open = db.prepare('SELECT * FROM group_membership WHERE group_id = ? AND employee_id = ? AND effective_to IS NULL').get(groupId, employeeId);
    if (!open) return false;
    if (effectiveTo <= (open.effective_from as string)) throw new ValidationError([`date: must be after the membership start (${open.effective_from})`]);
    db.prepare('UPDATE group_membership SET effective_to = ? WHERE group_id = ? AND employee_id = ? AND effective_from = ?')
      .run(effectiveTo, groupId, employeeId, open.effective_from as string);
    audit(db, { actor, entityType: 'group_membership', entityId: `${groupId}:${employeeId}`, action: 'update', before: { effectiveTo: null }, after: { effectiveTo } });
    return true;
  });
}

// --------------------------------------------------- materialized reads

export function assignmentsForEmployee(db: Db, employeeId: string) {
  return db.prepare(
    `SELECT m.policy_type_id, m.policy_id, p.name AS policy_name, m.rule_id, m.as_of
     FROM materialized_assignment m JOIN policy p ON p.id = m.policy_id
     WHERE m.employee_id = ? ORDER BY m.policy_type_id, m.policy_id`,
  ).all(employeeId).map((r) => ({ policyTypeId: r.policy_type_id, policyId: r.policy_id, policyName: r.policy_name, ruleId: r.rule_id, asOf: r.as_of }));
}

export function assigneesOfPolicy(db: Db, policyId: string) {
  return db.prepare(
    `SELECT m.employee_id, e.name, m.rule_id, m.as_of FROM materialized_assignment m JOIN employee e ON e.id = m.employee_id
     WHERE m.policy_id = ? ORDER BY m.employee_id`,
  ).all(policyId).map((r) => ({ employeeId: r.employee_id, name: r.name, ruleId: r.rule_id, asOf: r.as_of }));
}

// ------------------------------------------------------------------ rules

export function listRules(db: Db) {
  return db.prepare('SELECT * FROM rule ORDER BY id').all().map(ruleFromRow);
}

export function getRule(db: Db, id: string) {
  const r = db.prepare('SELECT * FROM rule WHERE id = ?').get(id);
  return r ? ruleFromRow(r) : null;
}

export type RuleInput = Omit<Rule, 'employeeId' | 'priority' | 'effectiveTo' | 'conditions'> &
  Partial<Pick<Rule, 'employeeId' | 'priority' | 'effectiveTo' | 'conditions'>>;

export class ValidationError extends Error {
  readonly details: string[];
  constructor(details: string[]) {
    super('validation failed');
    this.details = details;
  }
}

export function validateRule(db: Db, r: Rule): void {
  const errors: string[] = [];
  if (typeof r.id !== 'string' || !/^[a-z0-9_]+$/.test(r.id)) errors.push('id: lowercase letters, digits and _ only');
  if (typeof r.name !== 'string' || r.name.trim() === '') errors.push('name: required');
  if (!Number.isInteger(r.priority)) errors.push('priority: must be an integer');
  if (typeof r.effectiveFrom !== 'string' || !isIsoDate(r.effectiveFrom)) errors.push('effectiveFrom: YYYY-MM-DD required');
  if (r.effectiveTo !== null && (typeof r.effectiveTo !== 'string' || !isIsoDate(r.effectiveTo))) errors.push('effectiveTo: YYYY-MM-DD or null');
  if (r.effectiveTo !== null && r.effectiveTo <= r.effectiveFrom) errors.push('effectiveTo: must be after effectiveFrom');
  if (!db.prepare('SELECT 1 FROM policy WHERE id = ?').get(r.policyId)) errors.push(`policyId: unknown policy '${r.policyId}'`);
  if (r.employeeId !== null && !db.prepare('SELECT 1 FROM employee WHERE id = ?').get(r.employeeId)) {
    errors.push(`employeeId: unknown employee '${r.employeeId}'`);
  }
  errors.push(...validateCondition(r.conditions));
  if (errors.length) throw new ValidationError(errors);
}

const RULE_COLUMNS = 'id, policy_id, name, employee_id, conditions, priority, effective_from, effective_to';
const ruleParams = (r: Rule) =>
  [r.id, r.policyId, r.name, r.employeeId, JSON.stringify(r.conditions), r.priority, r.effectiveFrom, r.effectiveTo] as const;
const stripTimestamps = ({ createdAt: _c, updatedAt: _u, ...rule }: ReturnType<typeof ruleFromRow>): Rule => rule;

export function createRule(db: Db, input: RuleInput, actor: string): Rule {
  const rule: Rule = { employeeId: null, priority: 0, effectiveTo: null, conditions: { all: [] }, ...input };
  validateRule(db, rule);
  return tx(db, () => {
    if (getRule(db, rule.id)) throw new ValidationError([`id: rule '${rule.id}' already exists`]);
    db.prepare(`INSERT INTO rule (${RULE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(...ruleParams(rule));
    audit(db, { actor, entityType: 'rule', entityId: rule.id, action: 'create', before: null, after: rule });
    return rule;
  });
}

/** Rules are edited in place; the audit log keeps every before/after. */
export function updateRule(db: Db, id: string, patch: Partial<Omit<Rule, 'id'>>, actor: string): Rule | null {
  return tx(db, () => {
    const existing = getRule(db, id);
    if (!existing) return null;
    const before = stripTimestamps(existing);
    const after: Rule = { ...before, ...patch, id };
    validateRule(db, after);
    db.prepare(
      `UPDATE rule SET policy_id = ?, name = ?, employee_id = ?, conditions = ?, priority = ?,
       effective_from = ?, effective_to = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(...ruleParams(after).slice(1), id);
    audit(db, { actor, entityType: 'rule', entityId: id, action: 'update', before, after });
    return after;
  });
}

// ------------------------------------------------------------------ audit

export interface AuditEntry {
  actor: string;
  entityType: 'rule' | 'employee' | 'group_membership' | 'assignment';
  entityId: string;
  action: string;
  before: unknown;
  after: unknown;
  reason?: string;
}

export function audit(db: Db, e: AuditEntry): void {
  db.prepare('INSERT INTO audit_log (actor, entity_type, entity_id, action, before, after, reason) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    e.actor, e.entityType, e.entityId, e.action,
    e.before === null ? null : JSON.stringify(e.before),
    e.after === null ? null : JSON.stringify(e.after),
    e.reason ?? null,
  );
}

export function listAudit(db: Db, filter: { entityType?: string; entityId?: string; limit?: number }) {
  return db.prepare(
    `SELECT * FROM audit_log WHERE (?1 IS NULL OR entity_type = ?1) AND (?2 IS NULL OR entity_id = ?2)
     ORDER BY id DESC LIMIT ?3`,
  ).all(filter.entityType ?? null, filter.entityId ?? null, filter.limit ?? 100).map((r) => ({
    id: r.id, at: r.at, actor: r.actor, entityType: r.entity_type, entityId: r.entity_id, action: r.action,
    before: r.before === null ? null : json(r.before), after: r.after === null ? null : json(r.after), reason: r.reason,
  }));
}
