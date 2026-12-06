// Plain-language rendering for non-engineers. Pure functions, no DOM, so it
// is unit-tested in Node (src/ui/format.test.ts). `ctx` supplies lookups:
//   { employeeName(id), groupName(id), policyName(id), ruleById(id) }

export const ATTRS = {
  department: { label: 'Department', kind: 'text' },
  country: { label: 'Country', kind: 'country' },
  state: { label: 'State / region', kind: 'text' },
  employment_type: { label: 'Employment type', kind: 'text' },
  pay_basis: { label: 'Pay basis', kind: 'text' },
  level: { label: 'Level', kind: 'text' },
  title: { label: 'Job title', kind: 'text' },
  manager_id: { label: 'Manager', kind: 'employee' },
  tenure_years: { label: 'Years worked here', kind: 'number' },
  tenure_months: { label: 'Months worked here', kind: 'number' },
  groups: { label: 'Groups', kind: 'group' },
  is_manager: { label: 'Manages people', kind: 'bool' },
  direct_report_count: { label: 'Direct reports', kind: 'number' },
};

export const COUNTRIES = { US: 'United States', IN: 'India', GB: 'United Kingdom', BR: 'Brazil', CA: 'Canada', DE: 'Germany' };
const STATES = { CA: 'California', NY: 'New York', TX: 'Texas', WA: 'Washington', KA: 'Karnataka' };
const WORDS = { W2: 'W-2 employee', contractor: 'Contractor', employee: 'Employee', hourly: 'Hourly', salaried: 'Salaried', ic: 'Individual contributor', manager: 'Manager', exec: 'Executive' };

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function fmtValue(attr, v, ctx) {
  if (v === undefined || v === null) return 'not set';
  if (Array.isArray(v)) return v.length ? v.map((x) => fmtValue(attr, x, ctx)).join(', ') : 'none';
  if (attr === 'country') return COUNTRIES[v] ?? v;
  if (attr === 'state') return STATES[v] ?? v;
  if (attr === 'manager_id' || attr === 'employee_id') return ctx.employeeName(v);
  if (attr === 'groups') return ctx.groupName(v);
  if (attr === 'tenure_years') return plural(v, 'year');
  if (attr === 'tenure_months') return plural(v, 'month');
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return WORDS[v] ?? String(v);
}

const OP_WORDS = { eq: 'is', neq: 'is not', in: 'is', contains: 'includes', gte: 'is at least', gt: 'is more than', lte: 'is at most', lt: 'is less than' };

/** One check, e.g. "State / region is California", "Worked here 2+ years". */
export function predicateText(p, ctx) {
  const { attr, op, value } = p;
  if (attr === 'groups' && op === 'contains') return `In the “${ctx.groupName(value)}” group`;
  if (attr === 'is_manager' && op === 'eq') return value ? 'Manages people' : 'Does not manage people';
  if (attr === 'tenure_years' || attr === 'tenure_months') {
    const unit = attr === 'tenure_years' ? 'year' : 'month';
    const phrase = { gte: `${value}+ ${unit}s`, gt: `more than ${plural(value, unit)}`, lt: `less than ${plural(value, unit)}`, lte: `${plural(value, unit)} or less`, eq: `exactly ${plural(value, unit)}` }[op];
    if (phrase) return `Worked here ${phrase}`;
  }
  const label = ATTRS[attr]?.label ?? attr;
  const shown = op === 'in' && Array.isArray(value) ? value.map((x) => fmtValue(attr, x, ctx)).join(' or ') : fmtValue(attr, value, ctx);
  return `${label} ${OP_WORDS[op] ?? op} ${shown}`;
}

/** Whole condition tree as one readable phrase. */
export function conditionText(c, ctx, nested = false) {
  if ('all' in c) {
    if (c.all.length === 0) return 'Everyone';
    const s = c.all.map((x) => conditionText(x, ctx, true)).join(' and ');
    return nested && c.all.length > 1 ? `(${s})` : s;
  }
  if ('any' in c) {
    if (c.any.length === 0) return 'No one';
    const s = c.any.map((x) => conditionText(x, ctx, true)).join(' or ');
    return nested && c.any.length > 1 ? `(${s})` : s;
  }
  if ('not' in c) return `not ${conditionText(c.not, ctx, true)}`;
  return predicateText(c, ctx);
}

/** "Who gets it" line for a rule. */
export function whoText(rule, ctx) {
  if (rule.employeeId) return `Only ${ctx.employeeName(rule.employeeId)} (manual override)`;
  return conditionText(rule.conditions, ctx);
}

/**
 * Flattens an evaluation trace into checks with the person's actual value:
 * [{ text: 'State / region is California', actual: 'California', passed: true }]
 */
export function traceChecks(trace, ctx) {
  if (!trace) return [];
  if (trace.kind === 'check') {
    // Traces call the rule's value `expected`.
    const p = { attr: trace.attr, op: trace.op, value: trace.expected };
    return [{ text: predicateText(p, ctx), actual: fmtValue(trace.attr, trace.actual, ctx), passed: trace.passed }];
  }
  if (trace.kind === 'not') {
    return traceChecks(trace.child, ctx).map((c) => ({ ...c, text: `Not: ${c.text}`, passed: !c.passed }));
  }
  if (trace.children.length === 0) return [{ text: trace.kind === 'all' ? 'Applies to everyone' : 'Applies to no one', actual: null, passed: trace.passed }];
  return trace.children.flatMap((t) => traceChecks(t, ctx));
}

/** Why rule `w` beat rule `l` (mirrors the engine's order: manual, priority, newer, id). */
export function beatReason(w, l) {
  if (w.manual !== l.manual) return 'manual overrides always win';
  if (w.priority !== l.priority) return 'it is ranked higher';
  if (w.effectiveFrom !== l.effectiveFrom) return 'it is the more recent rule';
  return 'equal rank, so the tie is broken by rule order';
}

export function fmtDate(iso) {
  if (!iso) return '';
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** "15 days a year", "Unlimited", "4% match"... from a policy's config. */
export function configText(config = {}) {
  const parts = [];
  for (const [k, v] of Object.entries(config)) {
    if (k === 'daysPerYear') parts.push(v === null ? 'Unlimited days' : `${v} days a year`);
    else if (k === 'hoursPerYear') parts.push(`${v} hours a year`);
    else if (k === 'matchPercent') parts.push(`${v}% employer match`);
    else if (k === 'periodsPerYear') parts.push(`${v} paychecks a year`);
    else if (k === 'amountUsd') parts.push(`$${v}`);
    else if (k === 'overtimeAfterHours') parts.push(`Overtime after ${v} hours a week`);
  }
  return parts.join(' · ');
}

/** When a rule is in effect, in words; '' for "always". */
export function effectiveText(rule, today) {
  const { effectiveFrom: from, effectiveTo: to } = rule;
  if (to && to <= today) return `Ended ${fmtDate(addDays(to, -1))}`;
  if (from > today) return `Starts ${fmtDate(from)}`;
  if (to) return `Until ${fmtDate(addDays(to, -1))}`;
  return '';
}

/**
 * Display order for policy types: required single policies first (pay,
 * holidays, time off), then optional single ones, then "can have several".
 */
export function compareTypes(a, b) {
  const rank = (t) => (t.cardinality === 'one' ? (t.required ? 0 : 1) : 2);
  return rank(a) - rank(b) || a.name.localeCompare(b.name);
}

/** Ranking used everywhere a list of rules is shown (same as the engine's). */
export function compareRules(a, b) {
  const am = a.employeeId !== null, bm = b.employeeId !== null;
  if (am !== bm) return am ? -1 : 1;
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom > b.effectiveFrom ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Policy ids assigned per type, for comparing two resolutions client-side. */
export function diffAssigned(before, after) {
  const changes = [];
  for (const t of after.types) {
    const b = before?.types.find((x) => x.policyTypeId === t.policyTypeId);
    const was = new Set(b?.assigned.map((a) => a.policyId) ?? []);
    const now = new Set(t.assigned.map((a) => a.policyId));
    for (const a of t.assigned) if (!was.has(a.policyId)) changes.push({ policyTypeId: t.policyTypeId, policyId: a.policyId, policyName: a.policyName, change: 'added' });
    for (const a of b?.assigned ?? []) if (!now.has(a.policyId)) changes.push({ policyTypeId: t.policyTypeId, policyId: a.policyId, policyName: a.policyName, change: 'removed' });
  }
  return changes;
}

/**
 * Plain reason for one added/removed policy, from full (traced) before and
 * after resolutions: "because State / region is California", "replaced by
 * California sick leave (it is ranked higher)", "no longer qualifies: ...".
 */
export function changeReason(change, before, after, ctx) {
  const at = after?.types.find((t) => t.policyTypeId === change.policyTypeId);
  if (change.change === 'added') {
    const hit = at?.assigned.find((a) => a.policyId === change.policyId)?.grantedBy[0];
    if (!hit) return '';
    if (hit.manual) return 'because of a manual override';
    const passed = traceChecks(hit.trace, ctx).filter((c) => c.passed).map((c) => c.text);
    return `because ${passed.length ? passed.join(' and ') : 'it applies to everyone'}`;
  }
  const bt = before?.types.find((t) => t.policyTypeId === change.policyTypeId);
  const former = bt?.assigned.find((a) => a.policyId === change.policyId)?.grantedBy ?? [];
  const lost = at?.overridden.find((o) => o.policyId === change.policyId);
  if (lost) {
    const winner = at.assigned[0];
    return `replaced by ${winner.policyName} (${beatReason(winner.grantedBy[0], lost.rule)})`;
  }
  const skipped = at?.skipped.find((s) => former.some((g) => g.ruleId === s.ruleId));
  if (skipped?.reason === 'not_effective') return 'the rule is no longer in effect';
  if (skipped) {
    const failed = traceChecks(skipped.trace, ctx).filter((c) => !c.passed).map((c) => `${c.text} (is ${c.actual})`);
    return `no longer qualifies${failed.length ? `: ${failed.join(', ')}` : ''}`;
  }
  return 'the rule that gave it no longer exists';
}

/** Who did it, in words. */
export function actorText(actor) {
  if (actor.startsWith('system:reconcile')) return 'Automatic update';
  if (actor === 'system:startup') return 'Daily check';
  if (actor === 'system:seed') return 'Setup';
  const [, name] = actor.split(':');
  return name ? `Admin (${name})` : actor;
}

/** One audit entry as { title, details[] }. */
export function auditText(e, ctx) {
  const who = actorText(e.actor);
  if (e.entityType === 'rule') {
    if (e.entityId === '*') return { title: 'Sample company and rules loaded', details: [] };
    const name = e.after?.name ?? e.entityId;
    if (e.action === 'create') return { title: `${who} created the rule “${name}”`, details: [`Who: ${whoText(e.after, ctx)}`, `Gives: ${ctx.policyName(e.after.policyId)}`] };
    const details = [];
    const b = e.before ?? {}, a = e.after ?? {};
    if (JSON.stringify(b.conditions) !== JSON.stringify(a.conditions)) details.push(`Who: ${conditionText(b.conditions, ctx)} → ${conditionText(a.conditions, ctx)}`);
    if (b.priority !== a.priority) details.push(`Priority: ${b.priority} → ${a.priority}`);
    if (b.policyId !== a.policyId) details.push(`Gives: ${ctx.policyName(b.policyId)} → ${ctx.policyName(a.policyId)}`);
    if (b.name !== a.name) details.push(`Name: ${b.name} → ${a.name}`);
    if (b.effectiveFrom !== a.effectiveFrom) details.push(`Starts: ${fmtDate(b.effectiveFrom)} → ${fmtDate(a.effectiveFrom)}`);
    if (b.effectiveTo !== a.effectiveTo) details.push(`Ends: ${b.effectiveTo ? fmtDate(b.effectiveTo) : 'never'} → ${a.effectiveTo ? fmtDate(a.effectiveTo) : 'never'}`);
    return { title: `${who} edited the rule “${name}”`, details };
  }
  if (e.entityType === 'employee') {
    const name = ctx.employeeName(e.entityId);
    if (e.action === 'create') return { title: `${who} hired ${name}`, details: [`Starts ${fmtDate(e.after?.hireDate)}`] };
    const b = e.before ?? {}, a = e.after ?? {};
    const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k]));
    const details = keys.map((k) => `${ATTRS[k]?.label ?? k}: ${fmtValue(k, b[k], ctx)} → ${fmtValue(k, a[k], ctx)}`);
    if (e.reason) details.push(e.reason.replace(/^attributes changed effective (.*)$/, (_, d) => `Effective ${fmtDate(d)}`));
    return { title: `${who} updated ${name}`, details };
  }
  if (e.entityType === 'group_membership') {
    const [g, emp] = e.entityId.split(':');
    return e.action === 'create'
      ? { title: `${who} added ${ctx.employeeName(emp)} to “${ctx.groupName(g)}”`, details: [`From ${fmtDate(e.after?.effectiveFrom)}`] }
      : { title: `${who} removed ${ctx.employeeName(emp)} from “${ctx.groupName(g)}”`, details: [`From ${fmtDate(e.after?.effectiveTo)}`] };
  }
  if (e.entityType === 'assignment') {
    const [emp, policy] = e.entityId.split(':');
    const verb = { assigned: 'now gets', unassigned: 'no longer gets', rule_changed: 'keeps' }[e.action] ?? e.action;
    const title = `${ctx.employeeName(emp)} ${verb} ${ctx.policyName(policy)}${e.action === 'rule_changed' ? ', through a different rule' : ''}`;
    return { title, details: [triggerText(e.reason, ctx)].filter(Boolean) };
  }
  return { title: `${who}: ${e.action} ${e.entityType} ${e.entityId}`, details: [] };
}

function triggerText(reason, ctx) {
  if (!reason) return '';
  let m;
  if ((m = reason.match(/^rule '(.+)' (created|updated)$/))) return `Because the rule “${ctx.ruleById(m[1])?.name ?? m[1]}” was ${m[2]}`;
  if ((m = reason.match(/^attributes of '(.+)' changed/))) return `Because ${ctx.employeeName(m[1])}'s details changed`;
  if ((m = reason.match(/^'(.+)' (joined|left) '(.+)'/))) return `Because ${ctx.employeeName(m[1])} ${m[2]} “${ctx.groupName(m[3])}”`;
  if ((m = reason.match(/^employee '(.+)' hired$/))) return `Because ${ctx.employeeName(m[1])} was hired`;
  if (reason.includes('catch-up') || reason.includes('scheduled')) return 'Daily check (dates moved on: anniversaries, rules starting or ending)';
  return reason;
}
