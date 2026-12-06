import { api } from '../api.js';
import { auditText } from '../format.js';
import { ctx } from '../store.js';
import { h, mount } from '../ui.js';

// The audit log in plain words: what admins changed, and what the system
// updated as a result.

const FILTERS = {
  admin: { label: 'Changes by people', match: (e) => e.entityType !== 'assignment' },
  auto: { label: 'Automatic policy updates', match: (e) => e.entityType === 'assignment' },
  all: { label: 'Everything', match: () => true },
};

export async function activityView(main, _segments, params, go) {
  const filter = FILTERS[params.get('show')] ? params.get('show') : 'admin';
  const entries = (await api.get('/audit?limit=500')).filter(FILTERS[filter].match);

  mount(main,
    h('h1', null, 'Activity'),
    h('p', { class: 'lead' }, 'Every change is recorded: who made it, what changed, and which policies were updated as a result.'),
    h('div', { class: 'tabs', role: 'tablist' }, Object.entries(FILTERS).map(([k, f]) =>
      h('button', { role: 'tab', 'aria-selected': String(k === filter), class: k === filter ? 'active' : '', onclick: () => go('/activity', { show: k }) }, f.label))),
    entries.length === 0
      ? h('p', { class: 'muted' }, 'Nothing here yet. Try editing a rule or changing someone’s details.')
      : h('ol', { class: 'activity' }, entries.map((e) => {
        const { title, details } = auditText(e, ctx);
        return h('li', { class: e.entityType },
          h('time', { datetime: e.at }, new Date(`${e.at.replace(' ', 'T')}Z`).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })),
          h('div', null, h('strong', null, title), details.length ? h('ul', null, details.map((d) => h('li', null, d))) : null));
      })));
}
