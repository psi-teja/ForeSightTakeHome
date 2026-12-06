// Domain types for the resolution engine. The engine never touches the
// database: callers load these shapes and hand them in, which is what keeps
// resolve() pure and trivially testable.

export type Cardinality = 'one' | 'many';

export interface PolicyType {
  id: string;
  name: string;
  cardinality: Cardinality;
  /** 'one' types: must every employee resolve to a policy? */
  required: boolean;
}

export interface Policy {
  id: string;
  policyTypeId: string;
  name: string;
}

export type Op = 'eq' | 'neq' | 'in' | 'gte' | 'gt' | 'lte' | 'lt' | 'contains';

export interface Predicate {
  attr: string;
  op: Op;
  value: unknown;
}

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | Predicate;

export interface Rule {
  id: string;
  policyId: string;
  name: string;
  /** Set => manual override for exactly this employee; beats every population rule. */
  employeeId: string | null;
  conditions: Condition;
  /** Higher wins. */
  priority: number;
  /** ISO date, inclusive. */
  effectiveFrom: string;
  /** ISO date, exclusive. null = open-ended. */
  effectiveTo: string | null;
}

export interface Catalog {
  policyTypes: PolicyType[];
  policies: Policy[];
  rules: Rule[];
}

/** Everything known about one employee as of one date (loaded by the caller). */
export interface EmployeeSnapshot {
  id: string;
  name: string;
  hireDate: string;
  /** The employee_version.attributes in effect on the date. */
  attributes: Record<string, unknown>;
  /** Group ids the employee belongs to on the date. */
  groups: string[];
  /** Employees whose manager_id points here on the date. */
  directReportCount: number;
}

/** The flat bag of values that rule conditions are evaluated against. */
export type Context = Record<string, unknown>;
