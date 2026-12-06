import { tx, type Db } from '../db/db.ts';
import { allEmployeeIds, audit, loadCatalog, loadSnapshots } from '../db/repo.ts';
import { diffResolutions, whyRemoved, type AssignmentChange } from '../engine/diff.ts';
import { resolve, ruleApplies } from '../engine/resolve.ts';
import type { Catalog, Rule } from '../engine/types.ts';

// Reconciliation keeps materialized_assignment (what payroll, IT and
// others read) equal to resolve(employee, asOf). It never decides anything
// itself: it re-runs the pure resolver and applies the difference, so the
// cache can always be rebuilt from scratch with reconcile(all).

export interface ReconcileChange {
  employeeId: string;
  policyTypeId: string;
  policyId: string;
  policyName: string;
  change: 'added' | 'removed' | 'rule_changed';
  ruleId: string | null;
  why: string;
}

export interface ReconcileResult {
  asOf: string;
  employeesChecked: number;
  changes: ReconcileChange[];
}

export interface Trigger {
  actor: string;
  reason: string;
}

interface Row { employee_id: string; policy_type_id: string; policy_id: string; rule_id: string }

/** Brings the cache for `ids` (null = everyone) in line with the rules as of `asOf`. Idempotent. */
export function reconcile(db: Db, ids: string[] | null, asOf: string, trigger: Trigger): ReconcileResult {
  return tx(db, () => {
    const targetIds = ids ?? allEmployeeIds(db);
    const load = loadSnapshots(db, targetIds, asOf);
    const catalog = loadCatalog(db);
    const policyName = new Map(catalog.policies.map((p) => [p.id, p.name]));

    const current = new Map<string, Map<string, Row>>();
    for (const r of db.prepare('SELECT * FROM materialized_assignment WHERE employee_id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(targetIds)) as unknown as Row[]) {
      if (!current.has(r.employee_id)) current.set(r.employee_id, new Map());
      current.get(r.employee_id)!.set(r.policy_id, r);
    }

    const changes: ReconcileChange[] = [];
    const insert = db.prepare('INSERT INTO materialized_assignment (employee_id, policy_type_id, policy_id, rule_id, as_of) VALUES (?, ?, ?, ?, ?)');
    const remove = db.prepare('DELETE FROM materialized_assignment WHERE employee_id = ? AND policy_id = ?');
    const setRule = db.prepare('UPDATE materialized_assignment SET rule_id = ? WHERE employee_id = ? AND policy_id = ?');

    for (const snap of load.snapshots) {
      const res = resolve(snap, catalog, asOf);
      const have = current.get(snap.id) ?? new Map<string, Row>();

      for (const type of res.types) {
        for (const a of type.assigned) {
          const primaryRule = a.grantedBy[0].ruleId;
          const existing = have.get(a.policyId);
          if (!existing) {
            insert.run(snap.id, type.policyTypeId, a.policyId, primaryRule, asOf);
            changes.push({ employeeId: snap.id, policyTypeId: type.policyTypeId, policyId: a.policyId, policyName: a.policyName, change: 'added', ruleId: primaryRule, why: `${a.why}; ${a.grantedBy[0].because}` });
          } else if (existing.rule_id !== primaryRule) {
            // Same policy, different reason: payroll does not care, the audit trail does.
            setRule.run(primaryRule, snap.id, a.policyId);
            changes.push({ employeeId: snap.id, policyTypeId: type.policyTypeId, policyId: a.policyId, policyName: a.policyName, change: 'rule_changed', ruleId: primaryRule, why: `now granted by '${primaryRule}' instead of '${existing.rule_id}'` });
          }
          have.delete(a.policyId);
        }
      }
      // Whatever is left in `have` is no longer assigned.
      for (const row of have.values()) {
        remove.run(snap.id, row.policy_id);
        const type = res.types.find((t) => t.policyTypeId === row.policy_type_id);
        changes.push({ employeeId: snap.id, policyTypeId: row.policy_type_id, policyId: row.policy_id, policyName: policyName.get(row.policy_id) ?? row.policy_id, change: 'removed', ruleId: null, why: whyRemoved([row.rule_id], row.policy_id, type) });
      }
    }

    // Not employed on asOf (future hire or terminated): nothing applies.
    for (const id of load.notEmployed) {
      for (const row of current.get(id)?.values() ?? []) {
        remove.run(id, row.policy_id);
        changes.push({ employeeId: id, policyTypeId: row.policy_type_id, policyId: row.policy_id, policyName: policyName.get(row.policy_id) ?? row.policy_id, change: 'removed', ruleId: null, why: `not employed on ${asOf}` });
      }
    }

    db.prepare('UPDATE materialized_assignment SET as_of = ? WHERE employee_id IN (SELECT value FROM json_each(?))').run(asOf, JSON.stringify(targetIds));
    for (const c of changes) {
      audit(db, {
        actor: trigger.actor,
        entityType: 'assignment',
        entityId: `${c.employeeId}:${c.policyId}`,
        action: c.change === 'added' ? 'assigned' : c.change === 'removed' ? 'unassigned' : 'rule_changed',
        before: null,
        after: { policyId: c.policyId, ruleId: c.ruleId, why: c.why, asOf },
        reason: trigger.reason,
      });
    }
    return { asOf, employeesChecked: load.snapshots.length + load.notEmployed.length, changes };
  });
}

// ------------------------------------------------- who does a change affect

/**
 * Employees whose resolution a rule edit can change: anyone the old or the
 * new version applies to (if a rule applies to someone in neither version,
 * it is not a candidate for them either way), plus anyone the cache says
 * holds a policy through this rule, as a guard against a stale cache.
 * Costs one rule evaluation per employee, not a full resolve.
 */
export function affectedByRuleChange(db: Db, before: Rule | null, after: Rule | null, date: string): string[] {
  const { snapshots } = loadSnapshots(db, null, date);
  const ids = new Set(snapshots.filter((s) => (before && ruleApplies(before, s, date)) || (after && ruleApplies(after, s, date))).map((s) => s.id));
  const ruleId = before?.id ?? after?.id;
  for (const r of db.prepare('SELECT employee_id FROM materialized_assignment WHERE rule_id = ?').all(ruleId ?? null)) ids.add(r.employee_id as string);
  return [...ids].sort();
}

/** Attribute change: the employee, plus old and new manager (their is_manager may flip). */
export function affectedByAttributeChange(employeeId: string, before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const ids = new Set([employeeId]);
  if (before.manager_id !== after.manager_id) {
    for (const m of [before.manager_id, after.manager_id]) if (typeof m === 'string') ids.add(m);
  }
  return [...ids].sort();
}

// ---------------------------------------------------------- rule impact

export interface RuleImpact {
  date: string;
  affectedCount: number;
  employees: { employeeId: string; name: string; changes: AssignmentChange[] }[];
}

/** What a rule create/edit would do on `date`, without saving it. */
export function ruleImpact(db: Db, before: Rule | null, after: Rule, date: string): RuleImpact {
  const current = loadCatalog(db);
  const proposed: Catalog = { ...current, rules: [...current.rules.filter((r) => r.id !== after.id), after] };
  const ids = affectedByRuleChange(db, before, after, date);
  const { snapshots } = loadSnapshots(db, ids, date);
  const employees = snapshots
    .map((s) => ({ employeeId: s.id, name: s.name, changes: diffResolutions(resolve(s, current, date), resolve(s, proposed, date)) }))
    .filter((e) => e.changes.length > 0);
  return { date, affectedCount: employees.length, employees };
}
