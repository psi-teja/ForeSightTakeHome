import { tx, type Db } from '../db/db.ts';
import {
  ValidationError, addMembership, applyAttributeChange, createEmployee, createRule, endMembership, getRule, updateRule,
  type NewEmployee, type RuleInput,
} from '../db/repo.ts';
import type { Rule } from '../engine/types.ts';
import { affectedByAttributeChange, affectedByRuleChange, reconcile, type ReconcileResult } from './reconcile.ts';

// Every change follows one shape, in one transaction:
//   write the source data -> work out who is affected -> reconcile them.
// If any step fails nothing is written, so the cache can never disagree
// with the data it was derived from.

const reconcileActor = (actor: string) => `system:reconcile (triggered by ${actor})`;

export function createRuleCommand(db: Db, input: RuleInput, actor: string, today: string) {
  return tx(db, () => {
    const rule = createRule(db, input, actor);
    const reconciled = reconcile(db, affectedByRuleChange(db, null, rule, today), today, { actor: reconcileActor(actor), reason: `rule '${rule.id}' created` });
    return { rule, reconciled };
  });
}

export function updateRuleCommand(db: Db, id: string, patch: Partial<Omit<Rule, 'id'>>, actor: string, today: string) {
  return tx(db, () => {
    const existing = getRule(db, id);
    if (!existing) return null;
    const rule = updateRule(db, id, patch, actor)!;
    const affected = affectedByRuleChange(db, existing, rule, today);
    const reconciled = reconcile(db, affected, today, { actor: reconcileActor(actor), reason: `rule '${id}' updated` });
    return { rule, reconciled };
  });
}

export function hireCommand(db: Db, e: NewEmployee, actor: string, today: string) {
  return tx(db, () => {
    createEmployee(db, e, actor);
    const ids = [e.id];
    if (typeof e.attributes.manager_id === 'string') ids.push(e.attributes.manager_id);
    return reconcile(db, ids, today, { actor: reconcileActor(actor), reason: `employee '${e.id}' hired` });
  });
}

export function changeAttributesCommand(
  db: Db, employeeId: string, effectiveFrom: string, patch: Record<string, unknown>, actor: string, today: string,
): { before: Record<string, unknown>; after: Record<string, unknown>; reconciled: ReconcileResult } | null {
  return tx(db, () => {
    const result = applyAttributeChange(db, employeeId, effectiveFrom, patch, actor);
    if (!result) return null;
    // A future-dated change does not alter today's assignments; the daily
    // run picks it up on its effective date. Reconciling now is still
    // correct (it finds no difference), and keeps the rule simple.
    const ids = affectedByAttributeChange(employeeId, result.before, result.after);
    const reconciled = reconcile(db, ids, today, { actor: reconcileActor(actor), reason: `attributes of '${employeeId}' changed effective ${effectiveFrom}` });
    return { ...result, reconciled };
  });
}

export function joinGroupCommand(db: Db, groupId: string, employeeId: string, effectiveFrom: string, actor: string, today: string) {
  return tx(db, () => {
    addMembership(db, groupId, employeeId, effectiveFrom, actor);
    return reconcile(db, [employeeId], today, { actor: reconcileActor(actor), reason: `'${employeeId}' joined '${groupId}' effective ${effectiveFrom}` });
  });
}

export function leaveGroupCommand(db: Db, groupId: string, employeeId: string, effectiveTo: string, actor: string, today: string) {
  return tx(db, () => {
    if (!endMembership(db, groupId, employeeId, effectiveTo, actor)) {
      throw new ValidationError([`${employeeId} has no open membership in ${groupId}`]);
    }
    return reconcile(db, [employeeId], today, { actor: reconcileActor(actor), reason: `'${employeeId}' left '${groupId}' effective ${effectiveTo}` });
  });
}
