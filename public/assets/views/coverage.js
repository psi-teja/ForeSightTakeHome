import { api } from '../api.js';
import { configText, fmtDate } from '../format.js';
import { ctx, store } from '../store.js';
import { h, mount } from '../ui.js';

// Company-wide view: who has what on a date, and who is missing a required
// policy. This is the admin's checklist after first setting up rules.

export async function coverageView(main, _segments, params, go) {
  const date = params.get('date') || store.today;
  const r = await api.post('/resolve', { date });
  const people = r.results;
  const gapCount = people.reduce((n, p) => n + p.gaps.length, 0);
  const person = (id) => h('a', { class: 'person', href: `#/people/${id}?date=${date}` }, ctx.employeeName(id));

  mount(main,
    h('div', { class: 'toolbar' },
      h('h1', null, 'Coverage'),
      h('label', null, 'As of ', h('input', { type: 'date', value: date, onchange: (e) => e.target.value && go('/coverage', { date: e.target.value }) }))),
    h('p', { class: 'lead' }, `${people.length} people on ${fmtDate(date)}. `,
      gapCount ? h('strong', { class: 'gap-text' }, `${gapCount} missing required ${gapCount === 1 ? 'policy' : 'policies'}.`) : 'Everyone has every required policy.'),
    h('div', { class: 'board' }, store.policyTypes.map((t) => {
      const missing = people.filter((p) => (p.assignments[t.id] ?? []).length === 0).map((p) => p.employeeId);
      return h('section', { class: `type-card${t.required && missing.length ? ' has-gap' : ''}` },
        h('header', null, h('h3', null, t.name), h('span', { class: 'hint' }, t.cardinality === 'one' ? 'One per person' : 'Can have several')),
        t.policies.map((p) => {
          const holders = people.filter((x) => (x.assignments[t.id] ?? []).includes(p.id)).map((x) => x.employeeId);
          return h('div', { class: 'coverage-row' },
            h('div', null, h('strong', null, p.name), h('span', { class: 'count' }, String(holders.length)), h('div', { class: 'muted small' }, configText(p.config))),
            h('div', { class: 'people' }, holders.length ? holders.map(person) : h('span', { class: 'muted small' }, 'Nobody')));
        }),
        missing.length
          ? h('div', { class: `coverage-row ${t.required ? 'gap' : 'muted'}` },
            h('strong', null, t.required ? '⚠ Missing' : 'Doesn’t apply'),
            h('div', { class: 'people' }, missing.map(person)))
          : null);
    })));
}
