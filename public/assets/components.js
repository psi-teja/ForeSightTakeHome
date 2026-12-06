import { COUNTRIES, addDays, beatReason, configText, effectiveText, fmtDate, fmtValue, traceChecks } from './format.js';
import { ctx, knownValues, policyById, store } from './store.js';
import { h } from './ui.js';

// ------------------------------------------------------------ policy board

/**
 * Policy cards for one resolution, grouped by policy type, each with a
 * native <details> "Why?" panel built from the engine's explanation.
 */
export function policyBoard(res, { personName, openType = null, highlight = new Map() } = {}) {
  // Same order as the catalog (store.policyTypes is sorted for display).
  const order = store.policyTypes.map((t) => t.id);
  const types = [...res.types].sort((a, b) => order.indexOf(a.policyTypeId) - order.indexOf(b.policyTypeId));
  return h('div', { class: 'board' }, types.map((t) => typeCard(t, res, personName, openType === t.policyTypeId, highlight)));
}

function typeCard(t, res, personName, open, highlight) {
  const hint = t.cardinality === 'one' ? 'One per person' : 'Can have several';
  return h('section', { class: `type-card${t.gap ? ' has-gap' : ''}`, id: `type-${t.policyTypeId}` },
    h('header', null, h('h3', null, t.policyTypeName), h('span', { class: 'hint' }, hint)),
    t.assigned.length === 0
      ? (t.gap
        ? h('p', { class: 'gap' }, '⚠ Missing: no rule gives this to ', personName, '. Add a rule that covers them.')
        : h('p', { class: 'muted' }, 'Doesn’t apply to ', personName, '.'))
      : t.assigned.map((a) => policyItem(t, a, personName, open, highlight.get(a.policyId))),
    t.skipped.length ? notApplied(t, personName) : null);
}

function policyItem(t, a, personName, open, mark) {
  const details = configText(policyById(a.policyId)?.config);
  return h('div', { class: `policy${mark ? ` mark-${mark}` : ''}` },
    h('div', { class: 'policy-head' },
      h('strong', null, a.policyName),
      mark === 'added' ? h('span', { class: 'badge new' }, 'New on this date') : null,
      a.grantedBy[0].manual ? h('span', { class: 'badge override' }, 'Manual override') : null),
    details ? h('div', { class: 'muted small' }, details) : null,
    h('details', { class: 'why', open: open || null },
      h('summary', null, 'Why?'),
      whyPanel(t, a, personName)));
}

function whyPanel(t, a, personName) {
  const [main, ...also] = a.grantedBy;
  const checks = main.manual ? [] : traceChecks(main.trace, ctx);
  return h('div', { class: 'why-body' },
    h('p', null, 'Given by the rule ', h('strong', null, `“${main.ruleName}”`), main.manual ? ', a manual override set just for this person.' : ', because:'),
    checks.length ? h('ul', { class: 'checks' }, checks.map((c) => checkItem(c, personName))) : null,
    also.length ? h('p', { class: 'muted small' }, 'Also given by: ', also.map((g) => `“${g.ruleName}”`).join(', '), '.') : null,
    t.overridden.length
      ? h('div', null, h('p', null, 'It won over:'), h('ul', { class: 'beats' }, t.overridden.map((o) =>
        h('li', null, h('strong', null, `“${o.rule.ruleName}”`), ` would have given ${o.policyName}, but this rule wins because ${beatReason(main, o.rule)}.`))))
      : null);
}

function checkItem(c, personName) {
  return h('li', { class: c.passed ? 'pass' : 'fail' },
    h('span', { class: 'tick', 'aria-label': c.passed ? 'met' : 'not met' }, c.passed ? '✓' : '✗'), ' ', c.text,
    c.actual !== null ? h('span', { class: 'muted' }, ` (${personName}: ${c.actual})`) : null);
}

function notApplied(t, personName) {
  return h('details', { class: 'skipped' },
    h('summary', null, `Rules that didn’t apply (${t.skipped.length})`),
    h('ul', null, t.skipped.map((s) => {
      const rule = ctx.ruleById(s.ruleId);
      if (s.reason === 'not_effective') {
        return h('li', null, h('strong', null, `“${s.ruleName}”`), h('span', { class: 'muted' }, ` — not in effect on this date${rule ? ` (${ruleWindow(rule)})` : ''}`));
      }
      const failed = traceChecks(s.trace, ctx).filter((c) => !c.passed);
      return h('li', null, h('strong', null, `“${s.ruleName}”`), ' ', ctx.policyName(s.policyId) !== s.ruleName ? h('span', { class: 'muted' }, `(gives ${ctx.policyName(s.policyId)})`) : null,
        h('ul', { class: 'checks' }, failed.map((c) => checkItem(c, personName))));
    })));
}

const ruleWindow = (r) => `${fmtDate(r.effectiveFrom)} – ${r.effectiveTo ? fmtDate(addDays(r.effectiveTo, -1)) : 'no end date'}`;

// ------------------------------------------------------------ employee form

export const EDITABLE = ['department', 'title', 'level', 'country', 'state', 'employment_type', 'pay_basis', 'manager_id'];
const CHOICES = {
  level: ['ic', 'manager', 'exec'],
  employment_type: ['W2', 'employee', 'contractor'],
  pay_basis: ['salaried', 'hourly'],
};
const LABELS = { department: 'Department', title: 'Job title', level: 'Level', country: 'Country', state: 'State / region', employment_type: 'Employment type', pay_basis: 'Pay basis', manager_id: 'Manager' };

/**
 * Employee details form. Returns { el, read() } where read() gives
 * { attributes, groups }. onInput fires on any edit.
 */
export function employeeForm({ attributes = {}, groups = [], selfId = null, onInput = () => {} }) {
  const inputs = {};
  const fields = EDITABLE.map((k) => {
    const v = attributes[k] ?? '';
    let input;
    if (k === 'country') {
      input = h('select', null, h('option', { value: '' }, '—'), Object.entries(COUNTRIES).map(([code, name]) => h('option', { value: code, selected: code === v || null }, name)));
    } else if (k === 'manager_id') {
      input = h('select', null, h('option', { value: '' }, 'No manager'),
        store.employees.filter((e) => e.id !== selfId).map((e) => h('option', { value: e.id, selected: e.id === v || null }, e.name)));
    } else if (CHOICES[k]) {
      input = h('select', null, h('option', { value: '' }, '—'), CHOICES[k].map((c) => h('option', { value: c, selected: c === v || null }, fmtValue(k, c, ctx))));
    } else {
      const listId = `known-${k}`;
      input = h('input', { type: 'text', value: v, list: listId, autocomplete: 'off' });
      inputs[`${k}__list`] = h('datalist', { id: listId }, knownValues(k).map((x) => h('option', { value: x })));
    }
    input.addEventListener('input', onInput);
    input.addEventListener('change', onInput);
    inputs[k] = input;
    return h('label', { class: 'field' }, h('span', null, LABELS[k]), input, inputs[`${k}__list`] ?? null);
  });

  const groupBoxes = store.groups.map((g) => {
    const box = h('input', { type: 'checkbox', value: g.id, checked: groups.includes(g.id) });
    box.addEventListener('change', onInput);
    return { id: g.id, box, el: h('label', { class: 'check' }, box, ' ', g.name) };
  });

  const el = h('div', { class: 'form-grid' }, fields,
    store.groups.length ? h('fieldset', { class: 'field groups' }, h('legend', null, 'Groups'), groupBoxes.map((g) => g.el)) : null);

  const read = () => {
    const out = {};
    for (const k of EDITABLE) {
      const val = inputs[k].value.trim();
      if (val !== '') out[k] = val;
    }
    return { attributes: out, groups: groupBoxes.filter((g) => g.box.checked).map((g) => g.id) };
  };
  return { el, read };
}

// ------------------------------------------------------------- timeline

/** Tenure thresholds the rules actually use (so only meaningful anniversaries show). */
function tenureThresholds() {
  const years = new Set();
  const walk = (c) => {
    if ('all' in c) c.all.forEach(walk);
    else if ('any' in c) c.any.forEach(walk);
    else if ('not' in c) walk(c.not);
    else if (c.attr === 'tenure_years' && typeof c.value === 'number') years.add(c.op === 'gt' ? c.value + 1 : c.value);
  };
  store.rules.forEach((r) => walk(r.conditions));
  return [...years].filter((y) => y > 0).sort((a, b) => a - b);
}

function anniversary(hireDate, years) {
  const [y, m, d] = hireDate.split('-').map(Number);
  const target = new Date(Date.UTC(y + years, m - 1, d));
  // Feb 29 hire in a non-leap year rolls to Mar 1, matching the engine.
  return target.toISOString().slice(0, 10);
}

function versionLabel(prev, next) {
  const changed = Object.keys({ ...prev, ...next }).filter((k) => JSON.stringify(prev[k]) !== JSON.stringify(next[k]));
  if (changed.includes('state') || changed.includes('country')) return `Moved to ${fmtValue('state', next.state, ctx) !== 'not set' ? fmtValue('state', next.state, ctx) : fmtValue('country', next.country, ctx)}`;
  if (changed.includes('department')) return `Moved to ${next.department}`;
  if (changed.includes('manager_id')) return `New manager: ${fmtValue('manager_id', next.manager_id, ctx)}`;
  return `${changed.map((k) => LABELS[k] ?? k).join(', ')} changed`;
}

/** Dates on which something about this person's policies could change. */
export function keyDates(history) {
  const dates = [{ date: history.hireDate, label: 'Started' }];
  history.versions.forEach((v, i) => {
    if (i > 0) dates.push({ date: v.effectiveFrom, label: versionLabel(history.versions[i - 1].attributes, v.attributes) });
  });
  for (const g of history.groups) {
    dates.push({ date: g.effectiveFrom, label: `Joined ${ctx.groupName(g.groupId)}` });
    if (g.effectiveTo) dates.push({ date: g.effectiveTo, label: `Left ${ctx.groupName(g.groupId)}` });
  }
  for (const y of tenureThresholds()) dates.push({ date: anniversary(history.hireDate, y), label: `${y}-year anniversary` });
  for (const r of store.rules) {
    if (r.employeeId && r.employeeId !== history.id) continue;
    if (r.effectiveFrom > history.hireDate) dates.push({ date: r.effectiveFrom, label: `Starts: ${r.name}` });
    if (r.effectiveTo && r.effectiveTo > history.hireDate) dates.push({ date: r.effectiveTo, label: `Ends: ${r.name}` });
  }
  const seen = new Set();
  return dates
    .filter((d) => d.date >= history.hireDate && !seen.has(`${d.date}|${d.label}`) && seen.add(`${d.date}|${d.label}`))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

export const ruleWhen = (rule) => effectiveText(rule, store.today);
