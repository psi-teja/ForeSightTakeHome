import { refresh } from './store.js';
import { h, mount, showError } from './ui.js';
import { activityView } from './views/activity.js';
import { coverageView } from './views/coverage.js';
import { hireView } from './views/hire.js';
import { peopleView } from './views/people.js';
import { profileView } from './views/profile.js';
import { rulesView } from './views/rules.js';
import { tourView } from './views/tour.js';

// Hash router: #/people/e_arjun?date=2026-03-01. Each view gets
// (main, pathSegments, params, go) and renders itself.

const ROUTES = {
  '': tourView,
  people: (main, segs, params, go) => (segs.length ? profileView(main, segs, params, go) : peopleView(main, segs, params, go)),
  hire: hireView,
  rules: rulesView,
  coverage: coverageView,
  activity: activityView,
};

const NAV = [['', 'Start here'], ['people', 'People'], ['hire', 'New hire'], ['rules', 'Rules'], ['coverage', 'Coverage'], ['activity', 'Activity']];

function go(path, params = {}) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const next = `#${path}${q.size ? `?${q}` : ''}`;
  if (window.location.hash === next) render();
  else window.location.hash = next;
}

async function render() {
  const [path, query = ''] = window.location.hash.replace(/^#\/?/, '').split('?');
  const [section = '', ...segs] = path.split('/').filter(Boolean);
  const view = ROUTES[section] ?? tourView;
  const main = document.getElementById('main');

  for (const a of document.querySelectorAll('nav a')) a.classList.toggle('active', a.dataset.section === section);
  document.querySelector('.overlay')?.remove();
  mount(main, h('p', { class: 'muted loading' }, 'Loading…'));
  try {
    await view(main, segs.map(decodeURIComponent), new URLSearchParams(query), go);
    main.focus({ preventScroll: true });
  } catch (err) {
    mount(main, h('div', { class: 'notice gap' }, h('strong', null, 'Could not load this page. '), err.message));
    showError(err);
  }
}

async function start() {
  mount(document.getElementById('nav'), NAV.map(([s, label]) => h('a', { href: `#/${s}`, 'data-section': s }, label)));
  try {
    await refresh();
  } catch (err) {
    mount(document.getElementById('main'), h('div', { class: 'notice gap' }, 'Cannot reach the server. Is it running (npm start)?'));
    return;
  }
  window.addEventListener('hashchange', () => { window.scrollTo(0, 0); render(); });
  render();
}

start();
