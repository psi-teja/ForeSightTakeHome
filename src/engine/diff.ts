import type { Resolution, TypeResolution } from './resolve.ts';

// Compares two resolutions of the same employee and says what changed and
// why. Used by preview (what-if before saving) and by reconcile (after
// saving), so admins see the same explanation in both places.

export interface AssignmentChange {
  policyTypeId: string;
  policyId: string;
  policyName: string;
  change: 'added' | 'removed';
  why: string;
}

const assignedIds = (t: TypeResolution | undefined) => new Set(t?.assigned.map((a) => a.policyId) ?? []);

export function diffResolutions(before: Resolution | null, after: Resolution | null): AssignmentChange[] {
  const typeIds = [...new Set([...(before?.types ?? []), ...(after?.types ?? [])].map((t) => t.policyTypeId))].sort();
  const changes: AssignmentChange[] = [];

  for (const typeId of typeIds) {
    const b = before?.types.find((t) => t.policyTypeId === typeId);
    const a = after?.types.find((t) => t.policyTypeId === typeId);
    const was = assignedIds(b);
    const now = assignedIds(a);

    for (const added of a?.assigned ?? []) {
      if (!was.has(added.policyId)) {
        changes.push({ policyTypeId: typeId, policyId: added.policyId, policyName: added.policyName, change: 'added', why: added.why });
      }
    }
    for (const removed of b?.assigned ?? []) {
      if (!now.has(removed.policyId)) {
        changes.push({ policyTypeId: typeId, policyId: removed.policyId, policyName: removed.policyName, change: 'removed', why: whyRemoved(removed.grantedBy.map((g) => g.ruleId), removed.policyId, a) });
      }
    }
  }
  return changes;
}

/** Looks up what became of the rules that used to grant the policy. */
export function whyRemoved(formerRuleIds: string[], policyId: string, after: TypeResolution | undefined): string {
  if (!after) return 'employee no longer resolvable on this date';
  const lost = after.overridden.find((o) => o.policyId === policyId);
  if (lost) return `replaced: lost to rule '${lost.lostToRuleId}', ${lost.reason}`;
  const skipped = after.skipped.find((s) => formerRuleIds.includes(s.ruleId));
  if (skipped) return skipped.reason === 'not_effective' ? `rule '${skipped.ruleId}' ${skipped.because}` : `no longer matches: ${skipped.because}`;
  return 'the rule granting it no longer exists';
}
