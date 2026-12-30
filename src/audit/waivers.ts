import type { DeliverMode, Waiver } from '../core/config.js';
import type { AuditFinding } from './index.js';
import { matchesPathPattern } from './protected-paths.js';

export function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export interface PartitionedWaivers {
  today: string;
  activeWaivers: Waiver[];
  expiredWaivers: Waiver[];
}

export function partitionWaivers(waivers: readonly Waiver[], now: Date): PartitionedWaivers {
  const today = formatUtcDate(now);
  const activeWaivers: Waiver[] = [];
  const expiredWaivers: Waiver[] = [];

  for (const waiver of waivers) {
    if (waiver.until >= today) {
      activeWaivers.push(waiver);
    } else {
      expiredWaivers.push(waiver);
    }
  }

  return { today, activeWaivers, expiredWaivers };
}

function findMatchingWaiver(finding: AuditFinding, activeWaivers: readonly Waiver[]): Waiver | undefined {
  for (const waiver of activeWaivers) {
    const ruleMatches = waiver.rule === '*' || waiver.rule === finding.rule;
    if (!ruleMatches) {
      continue;
    }
    if (waiver.target === undefined) {
      return waiver;
    }
    if (finding.path !== undefined && matchesPathPattern(finding.path, waiver.target)) {
      return waiver;
    }
  }
  return undefined;
}

export interface AppliedWaiversResult {
  findings: AuditFinding[];
  activeWaivers: Waiver[];
  expiredWaivers: Waiver[];
}

export function applyWaivers(
  rawFindings: readonly AuditFinding[],
  waivers: readonly Waiver[],
  now: Date,
): AppliedWaiversResult {
  const { today, activeWaivers, expiredWaivers } = partitionWaivers(waivers, now);

  const findings: AuditFinding[] = rawFindings.map((finding) => {
    if (finding.rule === 'waiver-expired') {
      return { ...finding };
    }
    const matched = findMatchingWaiver(finding, activeWaivers);
    if (!matched) {
      return { ...finding };
    }
    return {
      ...finding,
      waived: true,
      waiverId: matched.id,
    };
  });

  for (const expired of expiredWaivers) {
    const expiredFinding: AuditFinding = {
      rule: 'waiver-expired',
      severity: 'error',
      message: `Waiver "${expired.id}" for rule "${expired.rule}" expired on ${expired.until} (today: ${today}).`,
      details: {
        waiverId: expired.id,
        rule: expired.rule,
        until: expired.until,
        today,
      },
    };
    if (expired.target !== undefined) {
      expiredFinding.path = expired.target;
    }
    findings.push(expiredFinding);
  }

  return { findings, activeWaivers, expiredWaivers };
}

export function computeAuditOk(findings: readonly AuditFinding[], mode: DeliverMode): boolean {
  if (mode === 'observe') {
    return true;
  }
  return !findings.some((finding) => finding.severity === 'error' && !finding.waived);
}
