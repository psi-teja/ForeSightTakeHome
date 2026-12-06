import { api } from '../api.js';
import { ruleWhen } from '../components.js';
import { ATTRS, COUNTRIES, addDays, compareRules, configText, fmtValue, whoText } from '../format.js';
import { ctx, knownValues, refresh, store } from '../store.js';
import { changeList, h, modal, mount, showError, toast } from '../ui.js';

// Rules, grouped by policy type and listed in the order they win. Editing
// always goes through "Preview impact" (who gains or loses what) before
// Save is enabled.

export function rulesView(main, _segments, params, go) {
  mount(main,
    h('h1', null, 'Rules'),
    h('p', { class: 'lead' }, 'Rules decide who gets each policy. For things a person can only have one of, like a pay schedule, the rule higher in the list wins when several apply. Manual overrides always come first.'),
    store.policyTypes.map((t) => typeSection(t, go)));

  const edit = params.get('edit');
  const rule = edit && store.rules.find((r) => r.id === edit);
  if (rule) editRule(rule, store.policyTypes.find((t) => t.policies.some((p) => p.id === rule.policyId)), go);
}

function typeSection(t, go) {
  const ids = new Set(t.policies.map((p) => p.id));
  const rules = store.rules.filter((r) => ids.has(r.policyId)).sort(compareRules);
  return h('section', { class: 'card rule-section' },
    h('header', { class: 'toolbar' },
      h('div', null, h('h2', null, t.name),
        h('p', { class: 'muted small' }, t.cardinality === 'one'
          ? `Each person gets exactly one${t.required ? ' (required)' : ', if any rule applies'}. Highest in the list wins.`
          : 'Everyone who matches a rule gets that policy. No ranking needed.')),
      h('button', { class: 'secondary', onclick: () => editRule(null, t, go) }, '+ Add rule')),
    h('ol', { class: `rules ${t.cardinality}` }, rules.map((r, i) => {
      const when = ruleWhen(r);
      return h('li', { class: when.startsWith('Ended') ? 'expired' : '' },
        t.cardinality === 'one' ? h('span', { class: 'rank', title: 'Position in the ranking' }, String(i + 1)) : null,
        h('div', { class: 'rule-main' },
          h('div', null, h('strong', null, r.name), r.employeeId ? h('span', { class: 'badge override' }, 'Manual override') : null, when ? h('span', { class: 'badge' }, when) : null),
          h('div', { class: 'rule-line' }, h('span', { class: 'label' }, 'Who'), whoText(r, ctx)),
          h('div', { class: 'rule-line' }, h('span', { class: 'label' }, 'Gets'), ctx.policyName(r.policyId),
            h('span', { class: 'muted small' }, ` ${configText(t.policies.find((p) => p.id === r.policyId)?.config) ? `(${configText(t.policies.find((p) => p.id === r.policyId)?.config)})` : ''}`))),
        h('button', { class: 'ghost', onclick: () => editRule(r, t, go) }, 'Edit'));
    })));
}

// ---------------------------------------------------------------- editor

const OPS = {
  text: [['eq', 'is'], ['neq', 'is not'], ['in', 'is any of']],
  country: [['eq', 'is'], ['neq', 'is not']],
  employee: [['eq', 'is'], ['neq', 'is not']],
  number: [['gte', 'is at least'], ['gt', 'is more than'], ['lte', 'is at most'], ['lt', 'is less than'], ['eq', 'is exactly']],
  bool: [['eq', 'is']],
  group: [['contains', 'includes']],
};
const PICKABLE = Object.keys(ATTRS).filter((k) => k !== 'title' && k !== 'tenure_months');

/** The builder handles "everyone", or one level of all/any over simple checks; anything deeper is edited as JSON. */
function toBuilder(c) {
  if ('all' in c && c.all.length === 0) return { mode: 'everyone', rows: [] };
  if ('attr' in c) return { mode: 'all', rows: [c] };
  for (const mode of ['all', 'any']) {
    if (mode in c && c[mode].every((x) => 'attr' in x && PICKABLE.includes(x.attr))) return { mode, rows: c[mode] };
  }
  return null;
}

function conditionRow(row, onChange, onRemove) {
  const attr = h('select', null, PICKABLE.map((k) => h('option', { value: k, selected: k === row.attr || null }, ATTRS[k].label)));
  const op = h('select');
  const valueBox = h('span', { class: 'value-box' });
  let valueInput;

  const kind = () => ATTRS[attr.value].kind;
  const buildOps = (selected) => {
    mount(op, OPS[kind()].map(([v, label]) => h('option', { value: v, selected: v === selected || null }, label)));
  };
  const buildValue = (value) => {
    const k = kind();
    if (k === 'country' && op.value !== 'in') valueInput = h('select', null, Object.entries(COUNTRIES).map(([c, n]) => h('option', { value: c, selected: c === value || null }, n)));
    else if (k === 'employee') valueInput = h('select', null, store.employees.map((e) => h('option', { value: e.id, selected: e.id === value || null }, e.name)));
    else if (k === 'group') valueInput = h('select', null, store.groups.map((g) => h('option', { value: g.id, selected: g.id === value || null }, g.name)));
    else if (k === 'bool') valueInput = h('select', null, h('option', { value: 'true', selected: value === true || null }, 'Yes'), h('option', { value: 'false', selected: value === false || null }, 'No'));
    else if (k === 'number') valueInput = h('input', { type: 'number', min: 0, value: value ?? 1 });
    else {
      const listId = `vals-${attr.value}`;
      valueInput = h('input', { type: 'text', list: listId, value: Array.isArray(value) ? value.join(', ') : (value ?? ''), placeholder: op.value === 'in' ? 'e.g. CA, NY' : '' });
      valueBox.append(h('datalist', { id: listId }, knownValues(attr.value).map((v) => h('option', { value: v }, fmtValue(attr.value, v, ctx)))));
    }
    valueInput.addEventListener('input', onChange);
    valueInput.addEventListener('change', onChange);
    valueBox.prepend(valueInput);
  };
  const reset = (value) => { mount(valueBox); buildValue(value); };

  attr.addEventListener('change', () => { buildOps(); reset(); onChange(); });
  op.addEventListener('change', () => { reset(); onChange(); });
  buildOps(row.op);
  buildValue(row.value);

  const el = h('div', { class: 'cond-row' }, attr, op, valueBox, h('button', { class: 'ghost', 'aria-label': 'Remove condition', onclick: () => { el.remove(); onRemove(); } }, '✕'));
  el.read = () => {
    const k = kind();
    const raw = valueInput.value.trim();
    let value;
    if (k === 'number') value = Number(raw);
    else if (k === 'bool') value = raw === 'true';
    else if (op.value === 'in') value = raw.split(',').map((x) => x.trim()).filter(Boolean);
    else value = raw;
    if (raw === '' || (k === 'number' && Number.isNaN(value))) throw new Error(`Enter a value for “${ATTRS[attr.value].label}”`);
    return { attr: attr.value, op: op.value, value };
  };
  return el;
}

function editRule(rule, type, go) {
  const isNew = rule === null;
  const manual = rule?.employeeId ?? null;
  let previewedBody = null;

  modal(isNew ? `New ${type.name.toLowerCase()} rule` : `Edit rule`, (close) => {
    const result = h('div', { class: 'preview-result' }, h('p', { class: 'muted' }, 'Preview the impact to see who would gain or lose a policy. Nothing is saved until you click Save.'));
    const save = h('button', { class: 'primary', disabled: true }, 'Save rule');
    const invalidate = () => { previewedBody = null; save.disabled = true; result.classList.add('stale'); };

    const name = h('input', { type: 'text', value: rule?.name ?? '', placeholder: 'e.g. Sales team: monitor stipend', oninput: invalidate });
    const policy = h('select', { onchange: invalidate }, type.policies.map((p) => h('option', { value: p.id, selected: p.id === rule?.policyId || null }, p.name)));
    const priority = h('input', { type: 'number', value: rule?.priority ?? 0, step: 1, oninput: invalidate });
    const from = h('input', { type: 'date', value: rule?.effectiveFrom ?? store.today, onchange: invalidate });
    // Admins think in "last day"; the engine stores the exclusive end.
    const lastDay = h('input', { type: 'date', value: rule?.effectiveTo ? addDays(rule.effectiveTo, -1) : '', onchange: invalidate });

    // Who: builder or JSON
    const parsed = toBuilder(rule?.conditions ?? { all: [] });
    const mode = h('select', { onchange: () => { rowsBox.hidden = mode.value === 'everyone'; addBtn.hidden = mode.value === 'everyone'; invalidate(); } },
      [['everyone', 'Everyone'], ['all', 'People who match ALL of these'], ['any', 'People who match ANY of these']].map(([v, l]) => h('option', { value: v, selected: v === (parsed?.mode ?? 'all') || null }, l)));
    const rowsBox = h('div', { class: 'cond-rows' });
    const addRow = (row = { attr: 'department', op: 'eq', value: '' }) => rowsBox.append(conditionRow(row, invalidate, invalidate));
    (parsed?.rows ?? []).forEach((r) => addRow(r));
    const addBtn = h('button', { class: 'ghost', onclick: () => { addRow(); invalidate(); } }, '+ Add condition');
    rowsBox.hidden = parsed?.mode === 'everyone';
    addBtn.hidden = parsed?.mode === 'everyone';
    const json = h('textarea', { rows: 6, oninput: invalidate }, JSON.stringify(rule?.conditions ?? { all: [] }, null, 2));

    const readConditions = () => {
      if (!parsed) return JSON.parse(json.value);
      if (mode.value === 'everyone') return { all: [] };
      const rows = [...rowsBox.children].map((el) => el.read());
      if (!rows.length) throw new Error('Add at least one condition, or choose “Everyone”.');
      return { [mode.value]: rows };
    };

    const body = () => ({
      name: name.value.trim(),
      policyId: policy.value,
      conditions: manual ? { all: [] } : readConditions(),
      priority: Number(priority.value),
      effectiveFrom: from.value,
      effectiveTo: lastDay.value ? addDays(lastDay.value, 1) : null,
    });

    const preview = async () => {
      let b;
      try { b = body(); } catch (err) { showError({ message: err.message }); return; }
      try {
        const r = isNew
          ? await api.post('/rules/impact', { id: 'preview_rule', ...b })
          : await api.post(`/rules/${rule.id}/impact`, b);
        previewedBody = b;
        result.classList.remove('stale');
        mount(result,
          h('h3', null, r.affectedCount === 0 ? 'Nobody’s policies would change today.' : `This would change policies for ${r.affectedCount} ${r.affectedCount === 1 ? 'person' : 'people'} today:`),
          r.employees.map((e) => h('div', { class: 'impact-person' }, h('a', { href: `#/people/${e.employeeId}` }, e.name), changeList(e.changes))));
        save.disabled = false;
      } catch (err) { showError(err); }
    };

    save.addEventListener('click', async () => {
      if (!previewedBody) return;
      try {
        const r = isNew
          ? await api.post('/rules', { id: newId(previewedBody.name), ...previewedBody })
          : await api.patch(`/rules/${rule.id}`, previewedBody);
        await refresh();
        close();
        const n = new Set(r.reconciled.changes.map((c) => c.employeeId)).size;
        toast(`Rule saved. ${n} ${n === 1 ? 'person' : 'people'} updated.`);
        go('/rules', {});
      } catch (err) { showError(err); }
    });

    return [
      h('div', { class: 'form-grid' },
        h('label', { class: 'field wide' }, h('span', null, 'Rule name (shown in explanations)'), name),
        h('label', { class: 'field' }, h('span', null, 'Gives'), policy),
        type.cardinality === 'one'
          ? h('label', { class: 'field' }, h('span', null, 'Priority (higher wins)'), priority,
            h('small', { class: 'muted' }, 'Others: ', store.rules.filter((r) => type.policies.some((p) => p.id === r.policyId) && r.id !== rule?.id && !r.employeeId).map((r) => `${r.name} = ${r.priority}`).join(' · ')))
          : null,
        h('label', { class: 'field' }, h('span', null, 'Starts on'), from),
        h('label', { class: 'field' }, h('span', null, 'Last day (optional)'), lastDay)),
      h('fieldset', { class: 'field who' }, h('legend', null, 'Who gets it'),
        manual
          ? h('p', null, `Only ${ctx.employeeName(manual)}. This is a manual override, so it beats every other rule.`)
          : parsed
            ? [mode, rowsBox, addBtn]
            : [h('p', { class: 'muted small' }, 'This rule is too complex for the simple editor. Edit it as JSON.'), json]),
      h('div', { class: 'actions' }, h('button', { class: 'secondary', onclick: preview }, 'Preview impact'), save),
      result,
    ];
  });
}

const newId = (name) => `${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'rule'}_${Date.now().toString(36).slice(-5)}`;
