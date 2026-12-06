# Policy Assignments

**Sai Teja Ganjae**: Foresight engineering take-home

A service that assigns HR policies (pay schedules, time off, benefits, app access, trainings and more) to employees based on rules. It answers *"what applies to this person on this date, and why?"* and keeps assignments correct as employees, groups and rules change.

- **Design (HLD, LLD, diagrams, admin experience, tradeoffs):** [docs/DESIGN.md](docs/DESIGN.md)
- **Demo video (6 min, the admin UI walkthrough):** [Google Drive](https://drive.google.com/file/d/1kCm4m_Z9xPR-MJWsCDXGjQDNch3a7xFE/view?usp=share_link)
- **Development recording (57 min, idle stretches cut):** [Google Drive](https://drive.google.com/file/d/1HQulVil_83qXXsMww21ObwHLTN5mWVqn/view?usp=share_link)

## Run it

Requires **Node 24+**. No other system dependencies: SQLite and TypeScript support are built into Node.

```bash
npm install
npm start            # creates data/app.db with sample data, serves http://localhost:3000
```

Port 3000 taken? Use `PORT=3001 npm start` (and that port in the commands below).

## Admin UI

Open **http://localhost:3000/** once the server is running. It's for HR admins, not engineers: everything is in plain language and every assignment has a **Why?** panel. The **Start here** page is a guided tour (it doubles as the demo script):

| Screen | What it shows |
|---|---|
| Start here | The three ideas (rules decide, strongest rule wins, everything is dated) and 8 one-click scenarios |
| People → profile | One person's policies on any date, why each applies and what it beat, a timeline of key dates, "what changed on this date", and **Change details** with an impact preview before saving |
| New hire | A form with a live panel of the policies the person will get, before anything is saved |
| Rules | Rules as sentences, in the order they win; edit with a condition builder, **Preview impact** (who gains or loses what), then save |
| Coverage | Who has each policy on a date, and who is missing a required one |
| Activity | The audit log in words: who changed what, and the automatic updates it caused |

No build step: plain ES modules in [public/](public/), served by the same Hono server.

| Command | What it does |
|---|---|
| `npm start` | Start the server. Creates and fills the database if it's missing |
| `npm run start:fresh` | Reset the sample data, then start |
| `npm test` | 56 tests: engine, API, reconciliation, UI wording |
| `npm run typecheck` | `tsc --noEmit` |

## Demo walkthrough

The sample company has 8 employees, each chosen to show one behaviour (see the top of [src/db/seed.ts](src/db/seed.ts)). Pipe any command through `| python3 -m json.tool` for readable output.

**1. Resolve (task 2): everything that applies to Arjun on a date, with reasons**
```bash
curl 'localhost:3000/employees/e_arjun/policies?date=2026-02-28'   # lives in NY
curl 'localhost:3000/employees/e_arjun/policies?date=2026-03-01'   # moved to CA: CA sick leave + meal break
curl 'localhost:3000/employees/e_arjun/policies?date=2026-12-20'   # 2-year anniversary: senior PTO
```

**2. "Why does X have Y as of Z?"**
```bash
curl 'localhost:3000/employees/e_farhan/policies/pay_monthly?date=2026-12-06'    # manual override wins
curl 'localhost:3000/employees/e_farhan/policies/pay_biweekly?date=2026-12-06'   # ...and what it beat
```

**3. Several employees at once, including one not yet hired**
```bash
curl -X POST localhost:3000/resolve -H 'content-type: application/json' \
  -d '{"date":"2025-01-01","employeeIds":["e_ananya","e_farhan","e_nobody"]}'
```

**4. Onboarding preview: what a new hire would get, before saving**
```bash
curl -X POST localhost:3000/preview -H 'content-type: application/json' \
  -d '{"newHire":{"name":"Kavya","hireDate":"2026-12-06"},"changes":{"attributes":{"country":"US","state":"CA","employment_type":"W2","pay_basis":"hourly","department":"Support"}}}'
```

**5. Reconcile (task 3): preview a rule edit, then apply it**
```bash
curl -X POST localhost:3000/rules/pto_2y/impact -H 'content-type: application/json' \
  -d '{"conditions":{"attr":"tenure_years","op":"gte","value":4}}'          # who would change; nothing saved
curl -X PATCH localhost:3000/rules/pto_2y -H 'content-type: application/json' -H 'x-actor: admin:sai' \
  -d '{"conditions":{"attr":"tenure_years","op":"gte","value":4}}'          # saved + reconciled
```

**6. Attribute change and group membership, reconciled immediately**
```bash
curl -X POST localhost:3000/employees/e_harish/changes -H 'content-type: application/json' -H 'x-actor: admin:sai' \
  -d '{"attributes":{"country":"IN","state":"KA"}}'                         # UK -> India: holiday calendar switches
curl -X POST localhost:3000/employees/e_rohan/changes -H 'content-type: application/json' \
  -d '{"attributes":{"manager_id":"e_gauri"}}'                              # Divya stops, Gauri starts being a manager
curl -X POST localhost:3000/groups/it_admins/members -H 'content-type: application/json' \
  -d '{"employeeId":"e_chitra"}'                                            # gains the admin console
```

**7. The daily job, time passing, and the audit trail**
```bash
curl -X POST localhost:3000/reconcile -H 'content-type: application/json' -d '{"date":"2027-01-01"}'
curl 'localhost:3000/audit?entityType=assignment&limit=5'
curl 'localhost:3000/policies/tr_manager/assignees'                         # what downstream systems read
```

Endpoint reference: [docs/DESIGN.md §5](docs/DESIGN.md#5-low-level-design).

## Code layout

```
src/
  engine/      pure: conditions, context (tenure, is_manager), resolve, diff (no I/O)
  db/          schema.sql, repo.ts (all SQL), seed.ts
  services/    reconcile.ts (affected set + resolve + apply), commands.ts (one transaction per change)
  api/         Hono routes (no business logic) and HTTP tests
  ui/          tests for the UI's plain-language layer
public/        admin UI: index.html + assets/ (format.js is pure and unit-tested; views/ has one file per screen)
  server.ts    entry point: open DB, seed if new, catch-up reconcile, serve
```

**Stack:** TypeScript run directly by Node 24, Hono, and `node:sqlite`. At runtime the only dependencies are `hono` and `@hono/node-server`.
