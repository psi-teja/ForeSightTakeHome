// Date helpers. Dates are ISO 'YYYY-MM-DD' strings throughout: they compare
// correctly as strings and avoid every timezone pitfall of Date objects.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Half-open range check: from <= date < to (to null = open-ended). */
export function isEffective(from: string, to: string | null, date: string): boolean {
  return from <= date && (to === null || date < to);
}

/**
 * Whole months completed between two dates. An anniversary counts on the
 * same day-of-month; a Feb 29 hire completes its year on Mar 1 in non-leap
 * years (the day-of-month 29 is never reached in February).
 */
export function wholeMonthsBetween(start: string, end: string): number {
  const [y1, m1, d1] = start.split('-').map(Number);
  const [y2, m2, d2] = end.split('-').map(Number);
  return (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0);
}
