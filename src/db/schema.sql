-- Policy assignment schema (SQLite).
--
-- Conventions
--   * Dates are ISO 'YYYY-MM-DD' TEXT; they compare correctly as strings.
--   * Effective ranges are half-open: [effective_from, effective_to).
--     effective_to NULL means "open-ended". A change on date D closes the old
--     row with effective_to = D and opens a new row with effective_from = D,
--     so there is never a gap or a double-count on the boundary day.
--   * Non-overlap of ranges per employee is enforced in application code
--     (SQLite has no exclusion constraints).
--   * JSON columns are TEXT validated with json_valid().

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- Catalog: what kinds of policies exist and the policies themselves
-- ---------------------------------------------------------------------------

-- One row per assignment slot. Cardinality lives here, not on the policy:
-- "vacation" is 'one' (exactly one vacation policy), "app_access" is 'many'.
-- Separate time-off categories are separate types (time_off_vacation,
-- time_off_sick) so "one per category" is just "one per type".
CREATE TABLE policy_type (
  id          TEXT PRIMARY KEY,                 -- e.g. 'pay_schedule'
  name        TEXT NOT NULL,
  cardinality TEXT NOT NULL CHECK (cardinality IN ('one', 'many')),
  -- 'one' + required: every employee must resolve to exactly one (pay
  -- schedule). 'one' + not required: at most one (shift policy only for
  -- hourly staff). Resolving to none is a configuration gap only if required.
  required    INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0, 1))
);

CREATE TABLE policy (
  id                 TEXT PRIMARY KEY,          -- e.g. 'pay_biweekly'
  policy_type_id     TEXT NOT NULL REFERENCES policy_type(id),
  name               TEXT NOT NULL,
  config             TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config))
);
CREATE INDEX idx_policy_type ON policy(policy_type_id);

-- ---------------------------------------------------------------------------
-- Rules: data, not code
-- ---------------------------------------------------------------------------

-- A rule says: "employees matching `conditions` get `policy`, between these
-- dates". Manual overrides are rules with employee_id set; they form a
-- tier that beats every population rule regardless of priority.
--
-- conditions JSON grammar:
--   Node      := { "all": Node[] } | { "any": Node[] } | { "not": Node } | Predicate
--   Predicate := { "attr": string, "op": Op, "value": any }
--   Op        := eq | neq | in | gte | gt | lte | lt | contains
--   {"all": []} matches everyone.
CREATE TABLE rule (
  id             TEXT PRIMARY KEY,
  policy_id      TEXT NOT NULL REFERENCES policy(id),
  name           TEXT NOT NULL,                 -- shown in explanations
  employee_id    TEXT REFERENCES employee(id),  -- NOT NULL => manual override
  conditions     TEXT NOT NULL DEFAULT '{"all":[]}' CHECK (json_valid(conditions)),
  priority       INTEGER NOT NULL DEFAULT 0,    -- higher wins
  effective_from TEXT NOT NULL,
  effective_to   TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);
CREATE INDEX idx_rule_policy   ON rule(policy_id);
CREATE INDEX idx_rule_employee ON rule(employee_id) WHERE employee_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Employees and their history
-- ---------------------------------------------------------------------------

-- Facts that never change.
CREATE TABLE employee (
  id        TEXT PRIMARY KEY,
  name      TEXT NOT NULL,
  hire_date TEXT NOT NULL            -- tenure is derived from this per as-of date
);

-- Full attribute snapshot per effective range (not one row per attribute).
-- e.g. {"department":"Engineering","country":"US","state":"CA",
--       "employment_type":"W2","pay_basis":"hourly","level":"exec",
--       "manager_id":"e_ananya"}
--
-- manager_id is an ordinary attribute: an employee's manager is a fact
-- about their employment, not something rules assign. Reporting changes are
-- therefore versioned like a relocation. Org-chart conditions read derived
-- context computed at resolve time from this column (is_manager =
-- someone's manager_id points at me on the as-of date).
CREATE TABLE employee_version (
  employee_id    TEXT NOT NULL REFERENCES employee(id),
  effective_from TEXT NOT NULL,
  effective_to   TEXT,
  attributes     TEXT NOT NULL CHECK (json_valid(attributes)),
  PRIMARY KEY (employee_id, effective_from),
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);
-- "Who reports to X on date D" backs is_manager and direct_report_count.
CREATE INDEX idx_version_manager
  ON employee_version(json_extract(attributes, '$.manager_id'));

-- Groups are first-class because "a group's membership changes" is a
-- reconcile trigger in its own right; affected employees = its members.
CREATE TABLE employee_group (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE group_membership (
  group_id       TEXT NOT NULL REFERENCES employee_group(id),
  employee_id    TEXT NOT NULL REFERENCES employee(id),
  effective_from TEXT NOT NULL,
  effective_to   TEXT,
  PRIMARY KEY (group_id, employee_id, effective_from),
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);
CREATE INDEX idx_membership_employee ON group_membership(employee_id);

-- ---------------------------------------------------------------------------
-- Reconciliation and audit
-- ---------------------------------------------------------------------------

-- Cached output of resolve(employee, today). Downstream systems (payroll,
-- IT provisioning) read this instead of resolving on every request.
-- reconcile() recomputes and diffs it; it is always rebuildable from the
-- tables above, so it is a cache, never a source of truth.
CREATE TABLE materialized_assignment (
  employee_id    TEXT NOT NULL REFERENCES employee(id),
  policy_type_id TEXT NOT NULL REFERENCES policy_type(id),
  policy_id      TEXT NOT NULL REFERENCES policy(id),
  rule_id        TEXT NOT NULL REFERENCES rule(id),
  as_of          TEXT NOT NULL,
  PRIMARY KEY (employee_id, policy_id)
);
CREATE INDEX idx_mat_policy ON materialized_assignment(policy_id);

-- Append-only. Rule edits, attribute changes, membership changes and the
-- assignment diffs they cause all land here.
CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL DEFAULT (datetime('now')),
  actor       TEXT NOT NULL,                 -- 'admin:ananya', 'system:reconcile'
  entity_type TEXT NOT NULL,                 -- rule | employee | group_membership | assignment
  entity_id   TEXT NOT NULL,
  action      TEXT NOT NULL,                 -- create | update | delete | assigned | unassigned
  before      TEXT CHECK (before IS NULL OR json_valid(before)),
  after       TEXT CHECK (after  IS NULL OR json_valid(after)),
  reason      TEXT                           -- e.g. "rule r_ca_meal edited"
);
CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id);
