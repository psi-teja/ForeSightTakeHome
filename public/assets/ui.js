// Tiny DOM toolkit. Text always goes in via text nodes (never innerHTML), so
// names and values from the database cannot inject markup.

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value' || k === 'checked') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

export const icon = (sym, label) => h('span', { class: 'icon', 'aria-label': label, role: label ? 'img' : null }, sym);

export function toast(message, kind = 'ok', details = []) {
  const box = document.getElementById('toasts');
  const t = h('div', { class: `toast ${kind}`, role: 'status' }, h('strong', null, message), details.length ? h('ul', null, details.map((d) => h('li', null, d))) : null);
  box.append(t);
  setTimeout(() => t.classList.add('leaving'), kind === 'error' ? 8000 : 5000);
  setTimeout(() => t.remove(), kind === 'error' ? 8400 : 5400);
}

export function showError(err) {
  toast(err.message ?? 'Something went wrong', 'error', err.details ?? []);
}

/** Modal dialog. Returns { close }. `build(close)` returns the body nodes. */
export function modal(title, build) {
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const overlay = h('div', { class: 'overlay', onclick: (e) => { if (e.target === overlay) close(); } },
    h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('header', null, h('h2', null, title), h('button', { class: 'ghost', onclick: close, 'aria-label': 'Close' }, '✕')),
      h('div', { class: 'dialog-body' }, build(close))));
  document.addEventListener('keydown', onKey);
  document.body.append(overlay);
  overlay.querySelector('input, select, textarea, button.primary')?.focus();
  return { close };
}

/** Replaces the children of `el`. */
export function mount(el, ...nodes) {
  el.replaceChildren(...nodes.flat().filter(Boolean));
}

export const debounce = (fn, ms) => {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
};

/** Small +/− list of policy changes. */
export function changeList(changes, reason) {
  if (!changes.length) return h('p', { class: 'muted' }, 'No change to anyone’s policies.');
  return h('ul', { class: 'changes' }, changes.map((c) => h('li', { class: c.change },
    h('span', { class: 'sign' }, c.change === 'added' ? '+' : '−'),
    h('span', null, h('strong', null, c.policyName), reason ? h('span', { class: 'muted' }, ` — ${reason(c)}`) : null))));
}
