import { api } from './api.js';
import { compareTypes } from './format.js';

// Reference data every screen needs (names, rules, policy catalog), loaded
// once and refreshed after any change.

export const store = {
  today: '',
  employees: [],
  policyTypes: [],
  rules: [],
  groups: [],
};

export async function refresh() {
  const meta = await api.get('/meta');
  const [employees, policyTypes, rules, groups] = await Promise.all([
    api.get(`/employees?date=${meta.today}`),
    api.get('/policy-types'),
    api.get('/rules'),
    api.get('/groups'),
  ]);
  policyTypes.sort(compareTypes);
  Object.assign(store, { today: meta.today, employees: employees.employees, policyTypes, rules, groups });
}

/** Lookups used by format.js. */
export const ctx = {
  employeeName: (id) => store.employees.find((e) => e.id === id)?.name ?? id,
  groupName: (id) => store.groups.find((g) => g.id === id)?.name ?? id,
  policyName: (id) => policyById(id)?.name ?? id,
  ruleById: (id) => store.rules.find((r) => r.id === id),
};

export function policyById(id) {
  for (const t of store.policyTypes) {
    const p = t.policies.find((x) => x.id === id);
    if (p) return { ...p, type: t };
  }
  return null;
}

/** Distinct known values of an attribute, for dropdown suggestions. */
export function knownValues(attr) {
  return [...new Set(store.employees.map((e) => e.attributes[attr]).filter((v) => v !== undefined && v !== null))].sort();
}
