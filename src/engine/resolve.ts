import { describe, evaluate, type Trace } from './conditions.ts';
import { buildContext } from './context.ts';
import { isEffective } from './dates.ts';
import type { Catalog, Context, EmployeeSnapshot, Policy, PolicyType, Rule } from './types.ts';

// resolve(employee, catalog, date) is a pure function: same inputs, same
// output, no I/O. Every rule ends up in exactly one bucket of the result
// (assigned / overridden / skipped), so the output answers both "why do I
// have this?" and "why don't I have that?".

export interface RuleHit {
  ruleId: string;
  ruleName: string;
  policyId: string;
  manual: boolean;
  priority: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  because: string;
  trace: Trace;
}

export interface Assigned {
  policyId: string;
  policyName: string;
  /** Matching rules that point at this policy, strongest first. */
  grantedBy: RuleHit[];
  why: string;
}

export interface Overridden {
  policyId: string;
  policyName: string;
  rule: RuleHit;
  lostToRuleId: string;
  reason: string;
}

export interface Skipped {
  ruleId: string;
  ruleName: string;
  policyId: string;
  reason: 'conditions_not_met' | 'not_effective';
  because: string;
  /** conditions_not_met only: the evaluation, so "why not" can show each failed check. */
  trace?: Trace;
}

export interface TypeResolution {
  policyTypeId: string;
  policyTypeName: string;
  cardinality: PolicyType['cardinality'];
  assigned: Assigned[];
  /** 'one' types only: rules that matched but lost the conflict. */
  overridden: Overridden[];
  skipped: Skipped[];
  /** No policy resolved for a 'one' type. */
  unassigned: boolean;
  /** unassigned on a required type: a configuration gap to surface to admins. */
  gap: boolean;
}

export interface Resolution {
  employeeId: string;
  date: string;
  context: Context;
  types: TypeResolution[];
}

/**
 * Total order over matching rules for one policy type, strongest first:
 *   1. manual override before population rule
 *   2. higher priority
 *   3. newer effective_from (the more recent decision wins)
 *   4. rule id, ascending: a stable last resort so there is never a coin flip
 */
export function compareHits(a: RuleHit, b: RuleHit): number {
  if (a.manual !== b.manual) return a.manual ? -1 : 1;
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom > b.effectiveFrom ? -1 : 1;
  return a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0;
}

/** Names the first step of compareHits that separates winner from loser. */
function decidingFactor(winner: RuleHit, loser: RuleHit): string {
  if (winner.manual !== loser.manual) return 'manual override beats rule-based assignment';
  if (winner.priority !== loser.priority) return `higher priority (${winner.priority} vs ${loser.priority})`;
  if (winner.effectiveFrom !== loser.effectiveFrom) {
    return `same priority, newer rule (effective ${winner.effectiveFrom} vs ${loser.effectiveFrom})`;
  }
  return `full tie, broken by rule id ('${winner.ruleId}' sorts before '${loser.ruleId}')`;
}

const byId = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, x]));
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function resolve(emp: EmployeeSnapshot, catalog: Catalog, date: string): Resolution {
  const ctx = buildContext(emp, date);
  const policies = byId(catalog.policies);
  const types = byId(catalog.policyTypes);

  // Bucket every relevant rule by policy type.
  const hits = new Map<string, RuleHit[]>();
  const skipped = new Map<string, Skipped[]>();
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);

  for (const rule of catalog.rules) {
    // Another employee's manual override is irrelevant, not "skipped".
    if (rule.employeeId !== null && rule.employeeId !== emp.id) continue;

    const policy = policies.get(rule.policyId);
    if (!policy) throw new Error(`rule ${rule.id} references unknown policy ${rule.policyId}`);
    if (!types.has(policy.policyTypeId)) throw new Error(`policy ${policy.id} has unknown type ${policy.policyTypeId}`);

    if (!isEffective(rule.effectiveFrom, rule.effectiveTo, date)) {
      push(skipped, policy.policyTypeId, {
        ruleId: rule.id, ruleName: rule.name, policyId: rule.policyId, reason: 'not_effective',
        because: `effective ${rule.effectiveFrom} to ${rule.effectiveTo ?? 'open-ended'}, not on ${date}`,
      });
      continue;
    }

    const trace = evaluate(rule.conditions, ctx);
    if (!trace.passed) {
      push(skipped, policy.policyTypeId, {
        ruleId: rule.id, ruleName: rule.name, policyId: rule.policyId, reason: 'conditions_not_met',
        because: describe(trace), trace,
      });
      continue;
    }
    push(hits, policy.policyTypeId, toHit(rule, trace));
  }

  const result = [...catalog.policyTypes]
    .sort((a, b) => cmpStr(a.id, b.id))
    .map((type): TypeResolution => {
      const matched = (hits.get(type.id) ?? []).sort(compareHits);
      const base = {
        policyTypeId: type.id,
        policyTypeName: type.name,
        cardinality: type.cardinality,
        skipped: (skipped.get(type.id) ?? []).sort((a, b) => cmpStr(a.ruleId, b.ruleId)),
      };
      const resolved = type.cardinality === 'one' ? resolveOne(matched, policies) : resolveMany(matched, policies);
      return { ...base, ...resolved, gap: type.required && resolved.unassigned };
    });

  return { employeeId: emp.id, date, context: ctx, types: result };
}

/**
 * Does this one rule apply to this employee on this date? Used to find who
 * a rule edit can affect: if a rule matches someone neither before nor
 * after the edit, it is not a candidate for them either way, so their
 * resolution cannot change.
 */
export function ruleApplies(rule: Rule, emp: EmployeeSnapshot, date: string): boolean {
  if (rule.employeeId !== null && rule.employeeId !== emp.id) return false;
  if (!isEffective(rule.effectiveFrom, rule.effectiveTo, date)) return false;
  return evaluate(rule.conditions, buildContext(emp, date)).passed;
}

function toHit(rule: Rule, trace: Trace): RuleHit {
  const manual = rule.employeeId !== null;
  return {
    ruleId: rule.id,
    ruleName: rule.name,
    policyId: rule.policyId,
    manual,
    priority: rule.priority,
    effectiveFrom: rule.effectiveFrom,
    effectiveTo: rule.effectiveTo,
    because: manual ? `manual override for ${rule.employeeId}` : describe(trace),
    trace,
  };
}

function resolveOne(matched: RuleHit[], policies: Map<string, Policy>) {
  if (matched.length === 0) return { assigned: [], overridden: [], unassigned: true };

  const winner = matched[0];
  // Other matching rules that grant the *same* policy agree with the winner;
  // they are supporting evidence, not losers.
  const agreeing = matched.filter((h) => h.policyId === winner.policyId);
  const losing = matched.filter((h) => h.policyId !== winner.policyId);

  const why = losing.length === 0
    ? agreeing.length === 1 ? 'only matching rule' : `all ${agreeing.length} matching rules agree`
    : `won over '${losing[0].ruleName}': ${decidingFactor(winner, losing[0])}`;

  return {
    assigned: [{ policyId: winner.policyId, policyName: policies.get(winner.policyId)!.name, grantedBy: agreeing, why }],
    overridden: losing.map((h): Overridden => ({
      policyId: h.policyId,
      policyName: policies.get(h.policyId)!.name,
      rule: h,
      lostToRuleId: winner.ruleId,
      reason: decidingFactor(winner, h),
    })),
    unassigned: false,
  };
}

function resolveMany(matched: RuleHit[], policies: Map<string, Policy>) {
  // Union: every matching rule contributes; duplicates collapse per policy.
  const grouped = new Map<string, RuleHit[]>();
  for (const h of matched) (grouped.get(h.policyId) ?? grouped.set(h.policyId, []).get(h.policyId)!).push(h);

  const assigned = [...grouped.entries()]
    .sort(([a], [b]) => cmpStr(a, b))
    .map(([policyId, grantedBy]): Assigned => ({
      policyId,
      policyName: policies.get(policyId)!.name,
      grantedBy,
      why: grantedBy.length === 1 ? `granted by '${grantedBy[0].ruleName}'` : `granted by ${grantedBy.length} rules`,
    }));
  return { assigned, overridden: [], unassigned: false };
}
