import { Hono, type Context as HonoContext } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Db } from '../db/db.ts';
import {
  ValidationError, assigneesOfPolicy, assignmentsForEmployee, getEmployeeHistory, getRule, listAudit, listPolicyTypes,
  listGroups, listRules, loadCatalog, loadSnapshots, validateRule, type NewEmployee, type RuleInput,
} from '../db/repo.ts';
import { isIsoDate } from '../engine/dates.ts';
import { diffResolutions } from '../engine/diff.ts';
import { resolve, type Resolution } from '../engine/resolve.ts';
import type { Catalog, EmployeeSnapshot, Rule } from '../engine/types.ts';
import {
  changeAttributesCommand, createRuleCommand, hireCommand, joinGroupCommand, leaveGroupCommand, updateRuleCommand,
} from '../services/commands.ts';
import { reconcile, ruleImpact } from '../services/reconcile.ts';

// HTTP layer: parse, call repo/engine, shape the response. No business
// logic lives here.

export const utcToday = () => new Date().toISOString().slice(0, 10);

/** Traces are large; responses drop them unless ?trace=1 asks for them. */
function shape<T>(data: T, keepTrace: boolean): T {
  return keepTrace ? data : JSON.parse(JSON.stringify(data, (k, v) => (k === 'trace' ? undefined : v)));
}

const actorOf = (c: HonoContext) => c.req.header('x-actor') ?? 'admin:demo';

async function body(c: HonoContext): Promise<Record<string, unknown>> {
  try {
    const b = await c.req.json();
    if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new Error();
    return b;
  } catch {
    throw new HTTPException(400, { message: 'body must be a JSON object' });
  }
}

/** Compact per-type view used by bulk resolve. */
function summarize(r: Resolution) {
  return {
    employeeId: r.employeeId,
    assignments: Object.fromEntries(r.types.map((t) => [t.policyTypeId, t.assigned.map((a) => a.policyId)])),
    gaps: r.types.filter((t) => t.gap).map((t) => t.policyTypeId),
  };
}

/** Answers "why does (or doesn't) employee X have policy Y on date Z?" */
function explainPolicy(r: Resolution, snap: EmployeeSnapshot, catalog: Catalog, policyId: string) {
  const policy = catalog.policies.find((p) => p.id === policyId);
  if (!policy) throw new HTTPException(404, { message: `unknown policy '${policyId}'` });
  const type = r.types.find((t) => t.policyTypeId === policy.policyTypeId)!;
  const assigned = type.assigned.find((a) => a.policyId === policyId);

  const rules = [
    ...(assigned?.grantedBy ?? []).map((h) => ({ ruleId: h.ruleId, ruleName: h.ruleName, outcome: 'granted', detail: h.because })),
    ...type.overridden.filter((o) => o.policyId === policyId).map((o) => ({
      ruleId: o.rule.ruleId, ruleName: o.rule.ruleName, outcome: 'overridden', detail: `matched (${o.rule.because}) but lost to '${o.lostToRuleId}': ${o.reason}`,
    })),
    ...type.skipped.filter((s) => s.policyId === policyId).map((s) => ({ ruleId: s.ruleId, ruleName: s.ruleName, outcome: s.reason, detail: s.because })),
  ];

  let status: 'assigned' | 'overridden' | 'not_matched' | 'no_rules';
  let summary: string;
  if (assigned) {
    status = 'assigned';
    summary = `${snap.name} has '${policy.name}' on ${r.date} via '${assigned.grantedBy[0].ruleName}' (${assigned.grantedBy[0].because}); ${assigned.why}.`;
  } else if (rules.some((x) => x.outcome === 'overridden')) {
    const winner = type.assigned[0];
    status = 'overridden';
    summary = `${snap.name} does not have '${policy.name}' on ${r.date}: a matching rule was outranked by '${winner.grantedBy[0].ruleName}', which assigns '${winner.policyName}'.`;
  } else if (rules.length) {
    status = 'not_matched';
    summary = `${snap.name} does not have '${policy.name}' on ${r.date}: no rule granting it applies.`;
  } else {
    status = 'no_rules';
    summary = `No rule assigns '${policy.name}' to ${snap.name}.`;
  }
  return { employeeId: snap.id, policyId, policyName: policy.name, policyTypeId: type.policyTypeId, date: r.date, status, summary, rules };
}

export interface AppOptions {
  /** Injectable clock so tests and demos are reproducible. */
  today?: () => string;
}

export function createApp(db: Db, opts: AppOptions = {}) {
  const app = new Hono();
  const today = opts.today ?? utcToday;

  const dateParam = (raw: string | undefined | null): string => {
    if (raw === undefined || raw === null || raw === '') return today();
    if (typeof raw !== 'string' || !isIsoDate(raw)) throw new HTTPException(400, { message: `date must be YYYY-MM-DD, got '${raw}'` });
    return raw;
  };

  /** Loads one employee's snapshot or responds 404 / 422. */
  const snapshotOr404 = (id: string, date: string) => {
    const load = loadSnapshots(db, [id], date);
    if (load.unknown.length) throw new HTTPException(404, { message: `unknown employee '${id}'` });
    if (load.notEmployed.length) throw new HTTPException(422, { message: `employee '${id}' is not employed on ${date}` });
    return load.snapshots[0];
  };

  app.onError((err, c) => {
    if (err instanceof ValidationError) return c.json({ error: 'validation_failed', details: err.details }, 400);
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: 'internal_error' }, 500);
  });
  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  app.get('/health', (c) => c.json({ ok: true }));
  /** The server's notion of today, so the UI follows the injectable clock. */
  app.get('/meta', (c) => c.json({ today: today() }));
  app.get('/groups', (c) => c.json(listGroups(db)));

  // ---------------------------------------------------------- catalog
  app.get('/policy-types', (c) => c.json(listPolicyTypes(db)));

  // -------------------------------------------------------- employees
  app.get('/employees', (c) => {
    const date = dateParam(c.req.query('date'));
    const { snapshots } = loadSnapshots(db, null, date);
    return c.json({ date, employees: snapshots });
  });

  app.get('/employees/:id', (c) => {
    const history = getEmployeeHistory(db, c.req.param('id'));
    if (!history) throw new HTTPException(404, { message: `unknown employee '${c.req.param('id')}'` });
    return c.json(history);
  });

  /** Task 2: every policy that applies on the date, with the reason for each. */
  app.get('/employees/:id/policies', (c) => {
    const date = dateParam(c.req.query('date'));
    const result = resolve(snapshotOr404(c.req.param('id'), date), loadCatalog(db), date);
    return c.json(shape(result, c.req.query('trace') === '1'));
  });

  /** Audit question: why does (or doesn't) X have Y as of Z? */
  app.get('/employees/:id/policies/:policyId', (c) => {
    const date = dateParam(c.req.query('date'));
    const snap = snapshotOr404(c.req.param('id'), date);
    const catalog = loadCatalog(db);
    return c.json(explainPolicy(resolve(snap, catalog, date), snap, catalog, c.req.param('policyId')));
  });

  /** Task 2 for a set of employees (all when employeeIds is omitted). */
  app.post('/resolve', async (c) => {
    const b = await body(c);
    const date = dateParam(b.date as string | undefined);
    const ids = b.employeeIds === undefined ? null : b.employeeIds;
    if (ids !== null && (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string'))) {
      throw new HTTPException(400, { message: 'employeeIds must be an array of strings' });
    }
    const load = loadSnapshots(db, ids as string[] | null, date);
    const catalog = loadCatalog(db);
    return c.json({
      date,
      results: load.snapshots.map((s) => summarize(resolve(s, catalog, date))),
      notEmployed: load.notEmployed,
      unknown: load.unknown,
    });
  });

  /**
   * What-if, nothing is saved. Either an existing employee with proposed
   * changes (attributes to set; null removes one; groups replaces the list),
   * or a new hire, to show which policies they would get before onboarding.
   */
  app.post('/preview', async (c) => {
    const b = await body(c);
    const date = dateParam(b.date as string | undefined);
    const catalog = loadCatalog(db);
    const changes = (b.changes ?? {}) as { attributes?: Record<string, unknown>; groups?: unknown };
    if (changes.groups !== undefined && (!Array.isArray(changes.groups) || !changes.groups.every((g) => typeof g === 'string'))) {
      throw new HTTPException(400, { message: 'changes.groups must be an array of strings' });
    }

    let before: Resolution | null = null;
    let current: EmployeeSnapshot;
    if (typeof b.employeeId === 'string') {
      current = snapshotOr404(b.employeeId, date);
      before = resolve(current, catalog, date);
    } else if (b.newHire && typeof b.newHire === 'object') {
      const h = b.newHire as Record<string, unknown>;
      if (typeof h.name !== 'string' || typeof h.hireDate !== 'string' || !isIsoDate(h.hireDate)) {
        throw new HTTPException(400, { message: 'newHire needs name and hireDate (YYYY-MM-DD)' });
      }
      current = { id: 'new_hire', name: h.name, hireDate: h.hireDate, attributes: {}, groups: [], directReportCount: 0 };
    } else {
      throw new HTTPException(400, { message: 'provide employeeId or newHire' });
    }

    const attributes = { ...current.attributes };
    for (const [k, v] of Object.entries(changes.attributes ?? {})) {
      if (v === null) delete attributes[k];
      else attributes[k] = v;
    }
    const proposed: EmployeeSnapshot = { ...current, attributes, groups: (changes.groups as string[] | undefined) ?? current.groups };
    const after = resolve(proposed, catalog, date);

    return c.json(shape({ date, changes: diffResolutions(before, after), before, after }, c.req.query('trace') === '1'));
  });

  // ------------------------------------------------------------ rules
  app.get('/rules', (c) => c.json(listRules(db)));

  app.get('/rules/:id', (c) => {
    const rule = getRule(db, c.req.param('id'));
    if (!rule) throw new HTTPException(404, { message: `unknown rule '${c.req.param('id')}'` });
    return c.json(rule);
  });

  /** Creates the rule and reconciles everyone it applies to, in one transaction. */
  app.post('/rules', async (c) => {
    const result = createRuleCommand(db, (await body(c)) as unknown as RuleInput, actorOf(c), today());
    return c.json(result, 201);
  });

  /** Dry run for a new rule: who would gain or lose what. Saves nothing. */
  app.post('/rules/impact', async (c) => {
    const b = await body(c);
    const rule = { employeeId: null, priority: 0, effectiveTo: null, conditions: { all: [] }, ...b } as unknown as Rule;
    validateRule(db, rule);
    return c.json(ruleImpact(db, getRule(db, rule.id), rule, dateParam(c.req.query('date'))));
  });

  /** Dry run for an edit (body is the same patch PATCH /rules/:id takes). */
  app.post('/rules/:id/impact', async (c) => {
    const existing = getRule(db, c.req.param('id'));
    if (!existing) throw new HTTPException(404, { message: `unknown rule '${c.req.param('id')}'` });
    const { createdAt: _c, updatedAt: _u, ...before } = existing;
    const patch = await body(c);
    delete patch.id;
    const after = { ...before, ...patch } as Rule;
    validateRule(db, after);
    return c.json(ruleImpact(db, before, after, dateParam(c.req.query('date'))));
  });

  /**
   * Partial update. There is deliberately no DELETE: a rule is retired by
   * setting effectiveTo, so resolutions of past dates stay explainable.
   */
  app.patch('/rules/:id', async (c) => {
    const patch = await body(c);
    delete patch.id;
    const result = updateRuleCommand(db, c.req.param('id'), patch, actorOf(c), today());
    if (!result) throw new HTTPException(404, { message: `unknown rule '${c.req.param('id')}'` });
    return c.json(result);
  });

  // ---------------------------------------------- employee & group writes

  /** Onboard: creates the employee and materializes their policies. Preview first with POST /preview. */
  app.post('/employees', async (c) => {
    const b = (await body(c)) as unknown as NewEmployee;
    const reconciled = hireCommand(db, { ...b, attributes: b.attributes ?? {} }, actorOf(c), today());
    return c.json({ employeeId: b.id, reconciled }, 201);
  });

  /** Attribute change effective from a date (relocation, department move, new manager). */
  app.post('/employees/:id/changes', async (c) => {
    const b = await body(c);
    const result = changeAttributesCommand(
      db, c.req.param('id'), dateParam(b.effectiveFrom as string | undefined),
      b.attributes as Record<string, unknown>, actorOf(c), today(),
    );
    if (!result) throw new HTTPException(404, { message: `unknown employee '${c.req.param('id')}'` });
    return c.json(result);
  });

  app.post('/groups/:groupId/members', async (c) => {
    const b = await body(c);
    if (typeof b.employeeId !== 'string') throw new HTTPException(400, { message: 'employeeId required' });
    const reconciled = joinGroupCommand(db, c.req.param('groupId'), b.employeeId, dateParam(b.effectiveFrom as string | undefined), actorOf(c), today());
    return c.json({ reconciled }, 201);
  });

  /** Ends membership: not a member from ?date= (default today). */
  app.delete('/groups/:groupId/members/:employeeId', (c) => {
    const reconciled = leaveGroupCommand(db, c.req.param('groupId'), c.req.param('employeeId'), dateParam(c.req.query('date')), actorOf(c), today());
    return c.json({ reconciled });
  });

  // ------------------------------------------- materialized assignments

  /** What downstream systems read: the cached current assignments. */
  app.get('/employees/:id/assignments', (c) => {
    if (!getEmployeeHistory(db, c.req.param('id'))) throw new HTTPException(404, { message: `unknown employee '${c.req.param('id')}'` });
    return c.json(assignmentsForEmployee(db, c.req.param('id')));
  });

  /** The many-to-many read: everyone who currently has a policy. */
  app.get('/policies/:id/assignees', (c) => c.json(assigneesOfPolicy(db, c.req.param('id'))));

  /**
   * Full or partial reconcile. Meant for the daily job (tenure thresholds,
   * future-dated rules and attribute changes coming into effect) and for
   * rebuilding the cache. `date` defaults to today; passing one simulates
   * the job running on that day.
   */
  app.post('/reconcile', async (c) => {
    const b = await body(c);
    const ids = b.employeeIds ?? null;
    if (ids !== null && (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string'))) {
      throw new HTTPException(400, { message: 'employeeIds must be an array of strings' });
    }
    return c.json(reconcile(db, ids as string[] | null, dateParam(b.date as string | undefined), { actor: actorOf(c), reason: 'manual or scheduled reconcile' }));
  });

  // ------------------------------------------------------------ audit
  app.get('/audit', (c) => {
    const limit = Number(c.req.query('limit') ?? 100);
    return c.json(listAudit(db, {
      entityType: c.req.query('entityType'),
      entityId: c.req.query('entityId'),
      limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 100,
    }));
  });

  return app;
}
