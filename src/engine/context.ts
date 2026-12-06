import { wholeMonthsBetween } from './dates.ts';
import type { Context, EmployeeSnapshot } from './types.ts';

/**
 * Attributes computed at resolve time rather than stored. Because they are
 * derived from the as-of date, crossing a tenure threshold needs no event:
 * resolving a later date simply sees the larger tenure.
 */
export const DERIVED_ATTRIBUTES = [
  'employee_id',
  'hire_date',
  'tenure_months',
  'tenure_years',
  'groups',
  'is_manager',
  'direct_report_count',
] as const;

export function buildContext(emp: EmployeeSnapshot, date: string): Context {
  if (date < emp.hireDate) {
    throw new RangeError(`${emp.id} is not employed on ${date} (hired ${emp.hireDate})`);
  }
  const tenureMonths = wholeMonthsBetween(emp.hireDate, date);
  return {
    ...emp.attributes,
    // Derived values are spread last so stored data can never shadow them.
    employee_id: emp.id,
    hire_date: emp.hireDate,
    tenure_months: tenureMonths,
    tenure_years: Math.floor(tenureMonths / 12),
    groups: [...emp.groups].sort(),
    is_manager: emp.directReportCount > 0,
    direct_report_count: emp.directReportCount,
  };
}
