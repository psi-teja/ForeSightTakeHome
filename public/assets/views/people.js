import { fmtDate, fmtValue } from '../format.js';
import { ctx, store } from '../store.js';
import { h, mount } from '../ui.js';

export function peopleView(main) {
  const rows = [...store.employees].sort((a, b) => a.name.localeCompare(b.name)).map((e) => {
    const a = e.attributes;
    const location = [fmtValue('state', a.state, ctx), fmtValue('country', a.country, ctx)].filter((x) => x !== 'not set').join(', ');
    return h('tr', { tabindex: 0, onclick: () => { location_(e.id); }, onkeydown: (ev) => { if (ev.key === 'Enter') location_(e.id); } },
      h('td', null, h('a', { href: `#/people/${e.id}` }, e.name)),
      h('td', null, a.title ?? ''),
      h('td', null, a.department ?? ''),
      h('td', null, location),
      h('td', null, a.manager_id ? ctx.employeeName(a.manager_id) : '—'),
      h('td', null, fmtValue('employment_type', a.employment_type, ctx), a.pay_basis === 'hourly' ? ', hourly' : ''),
      h('td', null, fmtDate(e.hireDate)));
  });
  mount(main,
    h('div', { class: 'toolbar' }, h('h1', null, 'People'), h('a', { class: 'button primary', href: '#/hire' }, '+ Add a new hire')),
    h('p', { class: 'lead' }, 'Pick someone to see every policy they have, and why.'),
    h('table', { class: 'table' },
      h('thead', null, h('tr', null, ['Name', 'Title', 'Department', 'Location', 'Manager', 'Type', 'Started'].map((t) => h('th', null, t)))),
      h('tbody', null, rows)));
}

const location_ = (id) => { window.location.hash = `#/people/${id}`; };
