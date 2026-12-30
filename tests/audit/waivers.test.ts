import { describe, expect, it } from 'vitest';
import type { Waiver } from '../../src/core/config.js';
import type { AuditFinding } from '../../src/audit/index.js';
import { applyWaivers, computeAuditOk, partitionWaivers } from '../../src/audit/waivers.js';

describe('waivers', () => {
  const now = new Date('2026-06-15T12:00:00Z');

  it('partitions waivers inclusively on the until date', () => {
    const waivers: Waiver[] = [
      { id: 'today-ok', rule: 'protected-path-modified', reason: 'Still active today', until: '2026-06-15' },
      { id: 'future-ok', rule: '*', reason: 'Future window', until: '2026-07-01' },
      { id: 'past-bad', rule: 'test-skips-increased', reason: 'Expired yesterday', until: '2026-06-14' },
    ];

    const result = partitionWaivers(waivers, now);
    expect(result.today).toBe('2026-06-15');
    expect(result.activeWaivers.map((w) => w.id)).toEqual(['today-ok', 'future-ok']);
    expect(result.expiredWaivers.map((w) => w.id)).toEqual(['past-bad']);
  });

  it('matches active waivers by rule and optional target pattern and never waives waiver-expired', () => {
    const findings: AuditFinding[] = [
      {
        rule: 'protected-path-modified',
        severity: 'error',
        message: 'modified schema',
        path: 'schemas/openapi.yaml',
      },
      {
        rule: 'protected-path-modified',
        severity: 'error',
        message: 'modified ci',
        path: '.github/workflows/ci.yml',
      },
      {
        rule: 'test-skips-increased',
        severity: 'error',
        message: 'skip added',
        path: 'packages/ui/button.test.ts',
      },
    ];

    const waivers: Waiver[] = [
      {
        id: 'schema-waiver',
        rule: 'protected-path-modified',
        target: 'schemas/',
        reason: 'Planned schema update',
        until: '2026-06-30',
      },
      {
        id: 'expired-wildcard',
        rule: '*',
        reason: 'Expired wildcard should emit error',
        until: '2026-06-01',
      },
      {
        id: 'ui-wildcard',
        rule: '*',
        target: 'packages/ui',
        reason: 'UI migration window',
        until: '2026-07-10',
      },
    ];

    const applied = applyWaivers(findings, waivers, now);
    expect(applied.findings[0]).toMatchObject({ waived: true, waiverId: 'schema-waiver' });
    expect(applied.findings[1]?.waived).toBeUndefined();
    expect(applied.findings[2]).toMatchObject({ waived: true, waiverId: 'ui-wildcard' });
    expect(applied.findings[3]).toMatchObject({
      rule: 'waiver-expired',
      severity: 'error',
      details: { waiverId: 'expired-wildcard', rule: '*', until: '2026-06-01', today: '2026-06-15' },
    });
    expect(applied.findings[3]?.waived).toBeUndefined();

    expect(computeAuditOk(applied.findings, 'enforce')).toBe(false);
    expect(computeAuditOk(applied.findings, 'observe')).toBe(true);
  });

  it('passes enforce mode when all error findings are waived and no warnings fail the gate', () => {
    const findings: AuditFinding[] = [
      { rule: 'config-not-at-base-ref', severity: 'warn', message: 'warn only' },
      {
        rule: 'protected-path-modified',
        severity: 'error',
        message: 'waived',
        path: 'scripts/verify.sh',
        waived: true,
        waiverId: 'w-1',
      },
    ];
    expect(computeAuditOk(findings, 'enforce')).toBe(true);
  });
});
