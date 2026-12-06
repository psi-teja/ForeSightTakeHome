import { api } from '../api.js';
import { EDITABLE, employeeForm, keyDates, policyBoard } from '../components.js';
import { addDays, changeReason, diffAssigned, fmtDate, fmtValue } from '../format.js';
import { ctx, refresh, store } from '../store.js';
import { changeList, h, modal, mount, showError, toast } from '../ui.js';

// One employee's policies on a chosen date, with the reason for each, the
// dates on which things changed, and a "change details" flow that previews
// the downstream effect before saving.

export async function profileView(main, [id], params, go) {
  const date = params.get('date') || store.today;
  const history = await api.get(`/employees/${id}`);

  if (date < history.hireDate) {
    mount(main, header(history, null, date), h('div', { class: 'notice' },
      `${history.name} hasn’t started yet on ${fmtDate(date)}. They start on ${fmtDate(history.hireDate)}. `,
      h('a', { href: `#/people/${id}?date=${history.hireDate}` }, 'Show their first day')));
    return;
  }

  const prevDate = addDays(date, -1);
  const [res, prev] = await Promise.all([
    api.get(`/employees/${id}/policies?date=${date}&trace=1`),
    prevDate >= history.hireDate ? api.get(`/employees/${id}/policies?date=${prevDate}&trace=1`) : null,
  ]);
  const changes = prev ? diffAssigned(prev, res) : [];
  const highlight = new Map(changes.filter((c) => c.change === 'added').map((c) => [c.policyId, 'added']));
  const gaps = res.types.filter((t) => t.gap);

  mount(main,
    header(history, res, date),
    dateBar(history, date, go),
    changes.length
      ? h('div', { class: 'notice changed' },
        h('strong', null, `What changed on ${fmtDate(date)}`),
        changeList(changes, (c) => changeReason(c, prev, res, ctx)))
      : null,
    gaps.length
      ? h('div', { class: 'notice gap' }, h('strong', null, 'Needs attention: '), `no rule gives ${history.name} a ${gaps.map((g) => g.policyTypeName.toLowerCase()).join(' or ')}.`)
      : null,
    h('div', { class: 'toolbar' },
      h('h2', null, `Policies on ${fmtDate(date)}`),
      h('button', { class: 'secondary', onclick: () => editDetails(history, go) }, 'Change details…')),
    policyBoard(res, { personName: history.name.split(' ')[0], openType: params.get('open'), highlight }));

  if (params.get('open')) document.getElementById(`type-${params.get('open')}`)?.scrollIntoView({ block: 'center' });
  if (params.get('edit')) editDetails(history, go);
}

function header(history, res, date) {
  const c = res?.context;
  const location = c ? [fmtValue('state', c.state, ctx), fmtValue('country', c.country, ctx)].filter((x) => x !== 'not set').join(', ') : '';
  return h('div', null,
    h('a', { href: '#/people', class: 'back' }, '← All people'),
    h('h1', null, history.name),
    c ? h('p', { class: 'subtitle' }, [c.title, c.department, location].filter(Boolean).join(' · ')) : null,
    c ? h('p', { class: 'facts' },
      h('span', null, 'Manager: ', h('strong', null, c.manager_id ? ctx.employeeName(c.manager_id) : 'none')),
      h('span', null, `Started ${fmtDate(history.hireDate)} (${fmtValue('tenure_years', c.tenure_years, ctx)} on ${fmtDate(date)})`),
      c.is_manager ? h('span', null, `Manages ${c.direct_report_count} ${c.direct_report_count === 1 ? 'person' : 'people'}`) : null,
      c.groups.length ? h('span', null, 'Groups: ', c.groups.map((g) => ctx.groupName(g)).join(', ')) : null) : null);
}

function dateBar(history, date, go) {
  const input = h('input', { type: 'date', value: date, min: history.hireDate, onchange: (e) => e.target.value && go(`/people/${history.id}`, { date: e.target.value }) });
  const chips = keyDates(history).map((d) => h('a', {
    class: `chip${d.date === date ? ' active' : ''}${d.date > store.today ? ' future' : ''}`,
    href: `#/people/${history.id}?date=${d.date}`,
    title: fmtDate(d.date),
  }, h('span', { class: 'chip-date' }, fmtDate(d.date)), ' ', d.label));
  return h('div', { class: 'datebar' },
    h('label', null, 'Show policies as of ', input),
    date !== store.today ? h('button', { class: 'ghost', onclick: () => go(`/people/${history.id}`, {}) }, 'Back to today') : h('span', { class: 'muted small' }, 'Today'),
    h('div', { class: 'timeline' }, h('span', { class: 'muted small' }, 'Key dates:'), chips));
}

/** Change-details dialog: edit, preview the policy impact, then save. */
function editDetails(history, go) {
  const latest = history.versions[history.versions.length - 1];
  // Edits start from today's state, whatever date the page is showing.
  const currentGroups = history.groups
    .filter((g) => g.effectiveFrom <= store.today && (g.effectiveTo === null || g.effectiveTo > store.today))
    .map((g) => g.groupId);
  let previewed = null;

  modal(`Change ${history.name}’s details`, (close) => {
    const effective = h('input', { type: 'date', value: store.today > latest.effectiveFrom ? store.today : latest.effectiveFrom, min: latest.effectiveFrom });
    const result = h('div', { class: 'preview-result' }, h('p', { class: 'muted' }, 'Make a change, then preview what it does to their policies before saving.'));
    const save = h('button', { class: 'primary', disabled: true }, 'Save change');
    const invalidate = () => {
      previewed = null;
      save.disabled = true;
      result.classList.add('stale');
    };
    const form = employeeForm({ attributes: latest.attributes, groups: currentGroups, selfId: history.id, onInput: invalidate });
    effective.addEventListener('change', invalidate);

    const pending = () => {
      const { attributes, groups } = form.read();
      const attrChanges = {};
      for (const k of EDITABLE) {
        const before = latest.attributes[k];
        const after = attributes[k];
        if ((before ?? '') !== (after ?? '')) attrChanges[k] = after ?? null;
      }
      return {
        attrChanges,
        joined: groups.filter((g) => !currentGroups.includes(g)),
        left: currentGroups.filter((g) => !groups.includes(g)),
        groups,
      };
    };

    const preview = async () => {
      const p = pending();
      if (!Object.keys(p.attrChanges).length && !p.joined.length && !p.left.length) {
        mount(result, h('p', { class: 'muted' }, 'Nothing has changed yet.'));
        return;
      }
      try {
        const r = await api.post('/preview?trace=1', { employeeId: history.id, date: effective.value, changes: { attributes: p.attrChanges, groups: p.groups } });
        previewed = p;
        result.classList.remove('stale');
        mount(result,
          h('h3', null, `From ${fmtDate(effective.value)}, ${history.name.split(' ')[0]}’s policies would change like this:`),
          changeList(r.changes, (c) => changeReason(c, r.before, r.after, ctx)),
          r.after.types.some((t) => t.gap) ? h('p', { class: 'gap' }, `⚠ They would have no ${r.after.types.filter((t) => t.gap).map((t) => t.policyTypeName.toLowerCase()).join(' or ')}.`) : null);
        save.disabled = false;
      } catch (err) { showError(err); }
    };

    save.addEventListener('click', async () => {
      if (!previewed) return;
      const p = previewed;
      const date = effective.value;
      try {
        let changed = 0;
        if (Object.keys(p.attrChanges).length) {
          changed += (await api.post(`/employees/${history.id}/changes`, { effectiveFrom: date, attributes: p.attrChanges })).reconciled.changes.length;
        }
        for (const g of p.joined) changed += (await api.post(`/groups/${g}/members`, { employeeId: history.id, effectiveFrom: date })).reconciled.changes.length;
        for (const g of p.left) changed += (await api.del(`/groups/${g}/members/${history.id}?date=${date}`)).reconciled.changes.length;
        await refresh();
        close();
        toast(date > store.today ? `Saved. Takes effect on ${fmtDate(date)}.` : `Saved. ${changed} policy assignment${changed === 1 ? '' : 's'} updated.`);
        go(`/people/${history.id}`, { date });
      } catch (err) { showError(err); }
    });

    return [
      form.el,
      h('label', { class: 'field effective' }, h('span', null, 'Takes effect on'), effective),
      h('div', { class: 'actions' }, h('button', { class: 'secondary', onclick: preview }, 'Preview impact'), save),
      result,
    ];
  });
}
