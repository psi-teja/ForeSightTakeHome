import type { Condition, Context, Op, Predicate } from './types.ts';

// A tiny condition language. Evaluation returns a trace with the same shape
// as the condition, recording the actual value seen for every check; that
// trace *is* the explanation shown to admins.

export type Trace =
  | { kind: 'all' | 'any'; passed: boolean; children: Trace[] }
  | { kind: 'not'; passed: boolean; child: Trace }
  | { kind: 'check'; attr: string; op: Op; expected: unknown; actual: unknown; passed: boolean };

type Comparable = number | string;

function comparable(a: unknown, b: unknown): [Comparable, Comparable] | null {
  if (typeof a === 'number' && typeof b === 'number') return [a, b];
  if (typeof a === 'string' && typeof b === 'string') return [a, b];
  return null;
}

const OPS: Record<Op, (actual: unknown, expected: unknown) => boolean> = {
  eq: (a, b) => a === b,
  neq: (a, b) => a !== b,
  in: (a, b) => Array.isArray(b) && b.includes(a),
  contains: (a, b) =>
    Array.isArray(a) ? a.includes(b) : typeof a === 'string' && typeof b === 'string' && a.includes(b),
  gte: (a, b) => { const p = comparable(a, b); return p !== null && p[0] >= p[1]; },
  gt: (a, b) => { const p = comparable(a, b); return p !== null && p[0] > p[1]; },
  lte: (a, b) => { const p = comparable(a, b); return p !== null && p[0] <= p[1]; },
  lt: (a, b) => { const p = comparable(a, b); return p !== null && p[0] < p[1]; },
};

export const OP_NAMES = Object.keys(OPS) as Op[];

function isPredicate(c: Condition): c is Predicate {
  return 'attr' in c;
}

/**
 * Evaluates every branch (no short-circuit) so the explanation shows the
 * full picture, including checks that would have failed.
 *
 * A missing attribute fails every check, including `neq`. To match
 * "everyone except CA" including people with no state, write
 * {"not": {"attr":"state","op":"eq","value":"CA"}}.
 */
export function evaluate(c: Condition, ctx: Context): Trace {
  if ('all' in c) {
    const children = c.all.map((x) => evaluate(x, ctx));
    return { kind: 'all', passed: children.every((t) => t.passed), children };
  }
  if ('any' in c) {
    const children = c.any.map((x) => evaluate(x, ctx));
    return { kind: 'any', passed: children.some((t) => t.passed), children };
  }
  if ('not' in c) {
    const child = evaluate(c.not, ctx);
    return { kind: 'not', passed: !child.passed, child };
  }
  const actual = ctx[c.attr];
  const passed = actual !== undefined && actual !== null && OPS[c.op](actual, c.value);
  return { kind: 'check', attr: c.attr, op: c.op, expected: c.value, actual: actual ?? null, passed };
}

/** Returns human-readable errors; empty means valid. Used before saving a rule. */
export function validateCondition(c: unknown, path = 'conditions'): string[] {
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return [`${path}: must be an object`];
  const o = c as Record<string, unknown>;
  const keys = Object.keys(o);

  for (const k of ['all', 'any'] as const) {
    if (k in o) {
      if (keys.length !== 1) return [`${path}: '${k}' must be the only key`];
      if (!Array.isArray(o[k])) return [`${path}.${k}: must be an array`];
      return (o[k] as unknown[]).flatMap((x, i) => validateCondition(x, `${path}.${k}[${i}]`));
    }
  }
  if ('not' in o) {
    if (keys.length !== 1) return [`${path}: 'not' must be the only key`];
    return validateCondition(o.not, `${path}.not`);
  }

  const errors: string[] = [];
  if (typeof o.attr !== 'string' || o.attr === '') errors.push(`${path}.attr: must be a non-empty string`);
  if (!OP_NAMES.includes(o.op as Op)) errors.push(`${path}.op: must be one of ${OP_NAMES.join(', ')}`);
  if (!('value' in o)) errors.push(`${path}.value: required`);
  if (o.op === 'in' && !Array.isArray(o.value)) errors.push(`${path}.value: 'in' needs an array`);
  if (['gte', 'gt', 'lte', 'lt'].includes(o.op as string) && !['number', 'string'].includes(typeof o.value)) {
    errors.push(`${path}.value: '${o.op}' needs a number or string`);
  }
  const extra = keys.filter((k) => !['attr', 'op', 'value'].includes(k));
  if (extra.length) errors.push(`${path}: unknown keys ${extra.join(', ')}`);
  return errors;
}

const OP_TEXT: Record<Op, string> = {
  eq: '=', neq: '≠', in: 'in', contains: 'contains', gte: '≥', gt: '>', lte: '≤', lt: '<',
};

/** One-line rendering, e.g. `state = "CA" (is "CA") ✓ AND tenure_years ≥ 2 (is 1) ✗`. */
export function describe(t: Trace): string {
  switch (t.kind) {
    case 'check':
      return `${t.attr} ${OP_TEXT[t.op]} ${JSON.stringify(t.expected)} (is ${JSON.stringify(t.actual)}) ${t.passed ? '✓' : '✗'}`;
    case 'not':
      return `NOT (${describe(t.child)})`;
    case 'all':
    case 'any': {
      if (t.children.length === 0) return t.kind === 'all' ? 'everyone' : 'no one';
      const joined = t.children.map(describe).join(t.kind === 'all' ? ' AND ' : ' OR ');
      return t.children.length === 1 ? joined : `(${joined})`;
    }
  }
}
