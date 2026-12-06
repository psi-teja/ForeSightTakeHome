import { api } from '../api.js';
import { employeeForm, policyBoard } from '../components.js';
import { fmtDate } from '../format.js';
import { refresh, store } from '../store.js';
import { debounce, h, mount, showError, toast } from '../ui.js';

// Onboarding: the policy panel updates as the form is filled in, so the
// admin sees exactly what the new hire will get before saving.

const SAMPLE = {
  name: 'Kavya Menon',
  attributes: { country: 'US', state: 'CA', department: 'Support', title: 'Support Specialist', level: 'ic', employment_type: 'W2', pay_basis: 'hourly', manager_id: 'e_gauri' },
};

export function hireView(main, _segments, params, go) {
  const sample = params.get('sample') === '1';
  const name = h('input', { type: 'text', value: sample ? SAMPLE.name : '', placeholder: 'Full name', autocomplete: 'off' });
  const start = h('input', { type: 'date', value: store.today });
  const panel = h('div', { class: 'hire-preview' });
  const form = employeeForm({ attributes: sample ? SAMPLE.attributes : { country: 'US', employment_type: 'W2', pay_basis: 'salaried', level: 'ic' }, onInput: () => update() });

  const update = debounce(async () => {
    const { attributes, groups } = form.read();
    const who = name.value.trim() || 'the new hire';
    try {
      const r = await api.post('/preview?trace=1', { date: start.value, newHire: { name: who, hireDate: start.value }, changes: { attributes, groups } });
      const gaps = r.after.types.filter((t) => t.gap);
      mount(panel,
        h('h2', null, `What ${who.split(' ')[0]} will get from ${fmtDate(start.value)}`),
        gaps.length ? h('div', { class: 'notice gap' }, '⚠ No rule gives them a ', gaps.map((g) => g.policyTypeName.toLowerCase()).join(' or '), '. Add or edit a rule before their start date.') : null,
        policyBoard(r.after, { personName: who.split(' ')[0] }));
    } catch (err) {
      mount(panel, h('p', { class: 'muted' }, err.details?.join(', ') || err.message));
    }
  }, 200);
  name.addEventListener('input', update);
  start.addEventListener('change', update);

  const hire = async () => {
    const full = name.value.trim();
    if (!full) { showError({ message: 'Please enter a name' }); name.focus(); return; }
    const { attributes, groups } = form.read();
    const id = `e_${full.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}_${Date.now().toString(36).slice(-4)}`;
    try {
      const r = await api.post('/employees', { id, name: full, hireDate: start.value, attributes, groups });
      await refresh();
      toast(`${full} was added`, 'ok', [`${r.reconciled.changes.filter((c) => c.employeeId === id).length} policies assigned`]);
      go(`/people/${id}`, { date: start.value });
    } catch (err) { showError(err); }
  };

  mount(main,
    h('h1', null, 'Add a new hire'),
    h('p', { class: 'lead' }, 'Fill in their details. The panel on the right shows which policies they will get, and why, before anything is saved.'),
    h('div', { class: 'split' },
      h('div', { class: 'card' },
        h('div', { class: 'form-grid' },
          h('label', { class: 'field' }, h('span', null, 'Full name'), name),
          h('label', { class: 'field' }, h('span', null, 'Start date'), start)),
        form.el,
        h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: hire }, 'Add employee'))),
      panel));
  update();
}
