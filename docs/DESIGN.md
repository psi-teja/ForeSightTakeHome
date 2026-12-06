# Policy Assignments: Design

**Author:** Sai Teja Ganjae

## 1. Core idea

Rules are **data**: each one says *"employees matching these conditions get this policy, between these dates, with this priority."* Resolution is a **pure function**:

```
resolve(employeeSnapshot, catalog, date) → Resolution
```

The function does no I/O and has no hidden state. Running it again on the same inputs gives the same answer, and for every rule that could apply it records why the rule won, lost, or didn't apply. Everything else is built on top:

| Question | How it's answered |
|---|---|
| What applies to X on date D? (task 2) | `resolve` |
| Why does X have Y as of Z? (audit) | `resolve`'s own output, cut down to Y |
| What would happen if…? (admin UX) | `resolve` on an edited snapshot or catalog, compared with the current result |
| Keep downstream systems correct (task 3) | `reconcile` = `resolve` + compare against the cache + apply the difference |

Because preview and reconcile both call the same function, what an admin is shown before saving always matches what happens after saving.

## 2. High-level design

```mermaid
flowchart LR
  admin["Admin UI / API client"] -->|"rules, employee changes, previews"| api["Hono API<br/>(parse + shape only)"]
  cron["Daily scheduler"] -->|"POST /reconcile"| api
  api --> queries["Queries<br/>resolve · explain · preview · impact"]
  api --> commands["Commands<br/>write → affected → reconcile<br/>(one transaction)"]
  commands --> reconciler["Reconciler<br/>resolve + diff + apply"]
  queries --> engine["Resolution engine<br/>pure, no I/O"]
  reconciler --> engine
  queries --> repo["Repo<br/>(all SQL)"]
  commands --> repo
  reconciler --> repo
  repo --> db[("SQLite<br/>policy_type · policy · rule<br/>employee · employee_version<br/>employee_group · group_membership<br/>materialized_assignment · audit_log")]
  downstream["Payroll · IT provisioning · LMS"] -->|"GET /employees/:id/assignments<br/>GET /policies/:id/assignees"| api
```

| Component | Responsibility | Code |
|---|---|---|
| Engine | Condition evaluation, derived context (tenure, `is_manager`), conflict resolution, explanations, diff | `src/engine/` |
| Repo | All SQL. The single place where "effective on date D" is written | `src/db/repo.ts` |
| Reconciler | Work out who's affected, re-resolve them, compare with `materialized_assignment`, apply, audit | `src/services/reconcile.ts` |
| Commands | One transaction per change: write the source data → reconcile the affected employees | `src/services/commands.ts` |
| API | Hono routes. No business logic | `src/api/app.ts` |

### How a change flows (an employee relocates)

```mermaid
sequenceDiagram
  participant A as Admin
  participant API
  participant C as Command (tx)
  participant R as Repo
  participant Rec as Reconciler
  participant E as Engine
  A->>API: POST /preview {employeeId, changes:{state:"CA"}}
  API->>E: resolve(before), resolve(after), diff
  API-->>A: +CA sick leave, +CA meal break, −standard sick leave (with reasons)
  A->>API: POST /employees/e_divya/changes {effectiveFrom, attributes:{state:"CA"}}
  API->>C: changeAttributes
  C->>R: close current version, open new one, audit(employee)
  C->>Rec: reconcile([e_divya] + old/new manager if manager_id changed)
  Rec->>E: resolve(snapshot, catalog, today)
  Rec->>R: insert/delete materialized rows, audit(assignment) per change
  C-->>API: commit (or roll back everything)
  API-->>A: {before, after, reconciled.changes}
```

## 3. Resolution semantics

**Context.** The values a rule's conditions are checked against:
- the attribute snapshot in effect on D: `department`, `country`, `state`, `employment_type`, `pay_basis`, `level`, `manager_id`, and any custom field;
- values derived for D: `tenure_years`, `tenure_months`, `groups`, `is_manager`, `direct_report_count`.

Derived values are computed from D, so **crossing a tenure threshold needs no event**: asking about a later date simply sees the higher tenure. Stored attributes can't overwrite derived ones.

**Conditions.** A small JSON format: `all` / `any` / `not` combining `{attr, op, value}`, where `op` is one of `eq neq in contains gte gt lte lt`.
- **Coverage:** this handles attribute, location, department, tenure, group and org-chart rules with one evaluator.
- **Missing attributes:** a missing attribute fails every check, so "state ≠ CA" doesn't silently match employees with no state.
- **Types:** values aren't converted between types, so a string `"2"` isn't ≥ 2.
- **Explanations:** every branch is evaluated, giving a full trace like `tenure_years ≥ 2 (is 1) ✗`.

**Cardinality** is set per policy type:
- **`one`** (pay schedule, vacation, sick leave, holiday calendar): if several rules match, conflict resolution picks exactly one winner.
- **`many`** (apps, trainings, stipends): the employee gets every matching policy, and two rules granting the same policy count as one assignment.
- **`required`** marks `one` types that every employee must have, such as a pay schedule. A missing required type is reported as a **gap**, which is a setup problem for the admin to fix, not an error.

**Conflict order** for `one` types. This is a total order, so the result never depends on chance:

1. A **manual override** (a rule with `employee_id` set) beats any rule based on employee attributes.
2. Higher **priority**.
3. Newer **`effective_from`**, because the more recent business decision should win.
4. **Rule ID** as the final tie-break.

The explanation names the first step that separated the winner from the loser, for example `won over 'Everyone: standard PTO': higher priority (10 vs 0)`. Matching rules that grant the same policy as the winner count as agreeing, not losing. That matters for reconciliation: removing one of them doesn't remove the assignment.

**Effective dates** include the start date and exclude the end date, for rules, attribute versions and group memberships alike. A change on day D ends the old row at D and starts the new one at D, so no day is missed or counted twice.

**Manager** is an employee attribute, not a policy. Who someone reports to is a fact about their job, recorded in HR workflows, not decided by rules. Making it an attribute keeps a full history and avoids a circular dependency: `is_manager` comes from one indexed lookup ("whose `manager_id` points at me on date D?").

## 4. Reconciliation (task 3)

`materialized_assignment` caches `resolve(employee, today)`. Payroll, IT and the training system read it, with indexes for both "this employee's policies" and "this policy's assignees". It's a **cache, never the source of truth**: `reconcile(all)` can rebuild it from scratch, and running reconcile twice changes nothing.

| Trigger | Who gets re-resolved |
|---|---|
| Attribute change | The employee, plus the old and new manager if `manager_id` changed (their `is_manager` may flip) |
| Group membership change | That employee |
| Rule created or edited | Employees the **old or new** version applies to. A rule that matches someone neither before nor after was never a candidate for them, so their result can't change. This costs one rule evaluation per employee, not a full resolve. Anyone the cache says got the policy through the rule is added as a safety net. |
| New hire | The new hire and their manager |
| Time passing (tenure, future-dated rules or attributes, expiring rules) | A daily full `POST /reconcile`, plus a catch-up run when the server starts |

**Guarantees:**
- **Atomic:** the source write, the reconcile and the audit entries are saved in one transaction. A failed write leaves the data, the cache and the log unchanged, and there's a test for this.
- **Audited:** each assignment change is logged as `assigned`, `unassigned` or `rule_changed`, with the reason, the trigger, and the admin who caused it, e.g. `system:reconcile (triggered by admin:teja)`. `rule_changed` covers the case where the policy stays the same but the reason changes.

## 5. Low-level design

### Schema (`src/db/schema.sql`)

| Table | Key columns | Notes |
|---|---|---|
| `policy_type` | `id`, `cardinality` (`one`/`many`), `required` | One time-off type per category, so "one per category" is just "one per type" |
| `policy` | `id`, `policy_type_id`, `config` JSON | `config` holds details such as days per year or match % |
| `rule` | `policy_id`, `conditions` JSON, `priority`, `employee_id` (set = manual override), `effective_from`, `effective_to` | Never deleted. Retired by setting `effective_to`, so past dates stay explainable |
| `employee` | `id`, `name`, `hire_date` | Facts that never change |
| `employee_version` | (`employee_id`, `effective_from`), `effective_to`, `attributes` JSON | Full snapshot per period. Indexed on `json_extract(attributes,'$.manager_id')` |
| `employee_group`, `group_membership` | membership with effective dates | A group is its own trigger, so the affected employees are its members |
| `materialized_assignment` | PK (`employee_id`, `policy_id`), `policy_type_id`, `rule_id`, `as_of` | The cache. Indexed by policy for "who has this policy" |
| `audit_log` | `actor`, `entity_type`, `entity_id`, `action`, `before`/`after` JSON, `reason` | Append-only |

Dates are stored as `YYYY-MM-DD` text, which sorts correctly as a string and avoids timezone problems. The database itself checks JSON validity, the cardinality value, and that end dates come after start dates. Overlapping ranges, manager loops and invalid conditions are checked in code.

### API

`date` defaults to today in UTC. Errors return `{error}`, or `{error, details[]}` for validation (400). Status codes are 404 for an unknown resource and 422 when the employee wasn't employed on the date. Writes accept an `X-Actor` header. `reconciled` below means `{asOf, employeesChecked, changes:[{employeeId, policyTypeId, policyId, policyName, change, ruleId, why}]}`.

| Method & path | Request | Response |
|---|---|---|
| `GET /employees/:id/policies?date=&trace=1` | | `{employeeId, date, context, types:[{policyTypeId, cardinality, assigned:[{policyId, grantedBy[], why}], overridden[], skipped[], unassigned, gap}]}` |
| `GET /employees/:id/policies/:policyId?date=` | | `{status: assigned\|overridden\|not_matched\|no_rules, summary, rules:[{ruleId, outcome, detail}]}` |
| `POST /resolve` | `{date?, employeeIds?}` | `{date, results:[{employeeId, assignments:{type:[policyId]}, gaps[]}], notEmployed[], unknown[]}` |
| `POST /preview` | `{date?, employeeId \| newHire:{name, hireDate}, changes:{attributes?, groups?}}` | `{date, changes:[{policyId, change, why}], before, after}`. Nothing is saved |
| `POST /employees` | `{id, name, hireDate, attributes, groups?}` | `201 {employeeId, reconciled}` |
| `POST /employees/:id/changes` | `{effectiveFrom?, attributes:{k: v \| null}}` | `{before, after, reconciled}` |
| `POST /groups/:groupId/members` | `{employeeId, effectiveFrom?}` | `201 {reconciled}` |
| `DELETE /groups/:groupId/members/:employeeId?date=` | | `{reconciled}` |
| `GET /rules`, `GET /rules/:id` | | `Rule[]`, `Rule` |
| `POST /rules` | `Rule` | `201 {rule, reconciled}` |
| `PATCH /rules/:id` | partial `Rule` | `{rule, reconciled}` |
| `POST /rules/impact?date=`, `POST /rules/:id/impact?date=` | `Rule` / partial `Rule` | `{date, affectedCount, employees:[{employeeId, name, changes[]}]}`. Nothing is saved |
| `POST /reconcile` | `{employeeIds?, date?}` | `reconciled` |
| `GET /employees/:id/assignments`, `GET /policies/:id/assignees` | | Cached rows (what downstream systems read) |
| `GET /employees`, `GET /employees/:id`, `GET /policy-types`, `GET /audit?entityType=&entityId=` | | Lists; employee history; catalog; audit entries (newest first) |

`Rule` = `{id, policyId, name, conditions, priority, employeeId, effectiveFrom, effectiveTo}`.

## 6. Admin experience

A working version is in `public/` (open `/` on the running server). Each screen calls the endpoints above, and all explanation text comes from the engine's own traces, so the UI can't disagree with what the engine decided.

- **First-time setup.** The admin starts from templates such as "US bi-weekly / global monthly pay" or "PTO by tenure", then edits them.
  - Rules read as sentences: *"Who: State is California and Worked here 2+ years. Gets: Senior PTO."* A condition builder edits them without JSON.
  - Each policy type lists its rules in the order they win, numbered. *Built:* editing priority as a number with the other rules' values shown beside it. *Next:* drag-to-reorder.
- **Coverage screen.** For each policy type, it shows who gets what and highlights **gaps**, such as "3 employees have no holiday calendar".
- **Timeline.** Each profile has a date picker and chips for the dates that matter to that person (start, moves, group changes, the anniversaries the rules use, rules starting or ending), plus a "what changed on this date" banner.
- **Onboarding.** As the hire form is filled in, a side panel lists the policies the person will get and why, using `POST /preview` with `newHire`. Saving creates the employee and assigns the policies.
- **Changing an attribute.** Before saving, a confirmation shows the effective date and the changes, e.g. *"+ CA sick leave, + CA meal break, − Standard sick leave (replaced by CA sick leave)"*.
- **Editing a rule.** The admin sees *"This change affects 2 people"* with the list before saving (`/rules/:id/impact`).
- **"Why" everywhere.** Each assigned policy on an employee profile has a "why?" link that shows the matching rule, the checks with their actual values, and which rules it beat (`/policies/:policyId`). A per-employee timeline from `audit_log` shows who changed what and what it caused.

## 7. Tradeoffs, limits, scaling

- **Rules are edited in place, with full before-and-after versions in the audit log.** Past dates are resolved using the rules *as configured now*.
  - **Not supported:** "what did the system believe on date Z" would need a second timeline (bitemporal tables).
  - **Workaround:** to change a policy from a given date, admins create a new rule with that `effective_from`.
- **Attribute history is append-only in this prototype.** A change dated before the latest version is rejected. A past correction would also need carrying into every later version.
- **The cache holds today only.** Past or future dates always go through `resolve`, which is exact.
- **SQLite and in-transaction reconcile** suit one company and a prototype. At scale:
  - **Database:** move to Postgres, with `company_id` on every table and in every index, and `jsonb` attributes with a GIN index.
  - **Rule loading:** cache rules per company, keyed by a version number that changes on every edit.
  - **Reconciling:** commands write source data plus an outbox entry. Workers reconcile affected employees in batches. Changes go out as events (*assigned* / *unassigned*) to payroll and IT, instead of being read by polling.
  - **Cost:** resolve is O(rules) per employee. 10k employees × 500 rules is about 5M condition checks for a full nightly run, which takes seconds and splits easily across employees.
- **Precise scheduling (future work).** Each employee's next change date (next tenure milestone, the next rule or attribute change) could be computed and queued, instead of a daily full run.
- **Not built:** authentication and permissions, multiple companies, approval workflows for rule changes, and a way to exclude a specific person from a `many` policy. The UI saves an attribute change and its group changes as separate calls, each in its own transaction; one combined endpoint would make them all-or-nothing.
