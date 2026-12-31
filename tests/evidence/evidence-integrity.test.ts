import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkEvidenceManifest,
  runEvidence,
} from '../../src/evidence/index.js';
import {
  cleanupTempDirs,
  createLogicProject,
} from './evidence-test-helpers.js';

afterEach(cleanupTempDirs);

describe('evidence integrity checks', () => {
  it('evidence --check catches a tampered archived report, a wrong commitSha, a hand-edited test count and a hand-edited coverage percentage', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'check-sha',
    });
    const manifestPath = result.manifestPath;

    const clean = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'check-sha',
      specPath: 'spec.md',
    });
    expect(clean.ok).toBe(true);

    const wrongSha = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'another-sha',
      specPath: 'spec.md',
    });
    expect(wrongSha.ok).toBe(false);
    expect(wrongSha.commitMatches).toBe(false);

    const rawManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const manifestEntries = rawManifest.entries as Array<Record<string, unknown>>;
    const logicEntry = manifestEntries.find((item) => item.id === 'AC-2');
    expect(logicEntry).toBeDefined();

    const editedCount = JSON.parse(JSON.stringify(rawManifest)) as Record<string, unknown>;
    const editedCountEntries = editedCount.entries as Array<Record<string, unknown>>;
    const editedCountLogic = editedCountEntries.find((item) => item.id === 'AC-2');
    (editedCountLogic?.unitEvidence as Record<string, unknown>).passed = 99;
    await writeFile(manifestPath, JSON.stringify(editedCount, null, 2), 'utf8');
    const countCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'check-sha',
      specPath: 'spec.md',
    });
    expect(countCheck.ok).toBe(false);
    expect(countCheck.unitEvidenceMismatches.join(' ')).toContain('passed test count mismatch');

    const editedCoverage = JSON.parse(JSON.stringify(rawManifest)) as Record<string, unknown>;
    const editedCoverageEntries = editedCoverage.entries as Array<Record<string, unknown>>;
    const editedCoverageLogic = editedCoverageEntries.find((item) => item.id === 'AC-2');
    (editedCoverageLogic?.coverage as Record<string, unknown>).linesPct = 42;
    await writeFile(manifestPath, JSON.stringify(editedCoverage, null, 2), 'utf8');
    const coverageCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'check-sha',
      specPath: 'spec.md',
    });
    expect(coverageCheck.ok).toBe(false);
    expect(coverageCheck.unitEvidenceMismatches.join(' ')).toContain('line coverage mismatch');

    await writeFile(
      path.join(dir, '.copilot-deliver', 'evidence', 'unit-results.json'),
      JSON.stringify({ testResults: [] }),
      'utf8',
    );
    const tampered = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'check-sha',
      specPath: 'spec.md',
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.unitEvidenceMismatches.join(' ')).toContain('sha256 mismatch');
  });

  it('rejects a manifest that records a coverage report without its sha256', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'hash-sha',
    });

    const raw = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
      unitEvidence?: Record<string, unknown>;
    };
    delete raw.unitEvidence?.coverageSha256;
    await writeFile(result.manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    const check = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'hash-sha',
      specPath: 'spec.md',
    });
    expect(check.ok).toBe(false);
    expect(check.unitEvidenceMismatches.join(' ')).toContain('no sha256 recorded');
  });

  it('rejects a hand-edited logic status', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'status-sha',
    });

    const raw = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
    };
    const logicEntry = raw.entries.find((item) => item.id === 'AC-2');
    expect(logicEntry?.status).toBe('verified');
    if (logicEntry) {
      logicEntry.status = 'failed';
    }
    await writeFile(result.manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    const check = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'status-sha',
      specPath: 'spec.md',
    });
    expect(check.ok).toBe(false);
    expect(check.unitEvidenceMismatches.join(' ')).toContain('status mismatch');
  });

  it('rejects a manifest that flips a logic AC to ui, lowers thresholds, or drops an AC', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'attack-sha',
    });
    const manifestPath = result.manifestPath;
    const honest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
      summary: Record<string, number>;
    };

    // (a) flip the mode to ui and claim a verified status without screenshots or axe evidence.
    const flipped = JSON.parse(JSON.stringify(honest)) as typeof honest;
    const flippedEntry = flipped.entries.find((item) => item.id === 'AC-2');
    if (flippedEntry) {
      flippedEntry.evidenceMode = 'ui';
      delete flippedEntry.unitEvidence;
      delete flippedEntry.coverage;
      flippedEntry.tests = ['fake'];
      flippedEntry.screenshots = [];
      flippedEntry.status = 'verified';
    }
    await writeFile(manifestPath, JSON.stringify(flipped, null, 2), 'utf8');
    const flippedCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'attack-sha',
      specPath: 'spec.md',
    });
    expect(flippedCheck.ok).toBe(false);
    expect(flippedCheck.unitEvidenceMismatches.join(' ')).toContain('evidence mode mismatch');

    // (b) lower the recorded thresholds so the real coverage would pass.
    const lowered = JSON.parse(JSON.stringify(honest)) as typeof honest;
    const loweredEntry = lowered.entries.find((item) => item.id === 'AC-2');
    if (loweredEntry) {
      (loweredEntry.coverage as Record<string, unknown>).thresholds = { lines: 0, branches: 0 };
    }
    await writeFile(manifestPath, JSON.stringify(lowered, null, 2), 'utf8');
    const loweredCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'attack-sha',
      specPath: 'spec.md',
    });
    expect(loweredCheck.ok).toBe(false);
    expect(loweredCheck.unitEvidenceMismatches.join(' ')).toContain('below the configured thresholds');

    // (c) drop the logic acceptance criterion from the manifest entirely.
    const dropped = JSON.parse(JSON.stringify(honest)) as typeof honest;
    dropped.entries = dropped.entries.filter((item) => item.id !== 'AC-2');
    dropped.summary = { total: 1, verified: 1, failed: 0, unverified: 0 };
    await writeFile(manifestPath, JSON.stringify(dropped, null, 2), 'utf8');
    const droppedCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'attack-sha',
      specPath: 'spec.md',
    });
    expect(droppedCheck.ok).toBe(false);
    expect(droppedCheck.unitEvidenceMismatches.join(' ')).toContain(
      'acceptance criterion from the specification is missing',
    );
  });

  it('rejects a manifest that deletes every unit evidence record while the spec declares a logic AC', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'stripped-sha',
    });

    const raw = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
      unitEvidence?: Record<string, unknown>;
    };
    delete raw.unitEvidence;
    for (const entry of raw.entries) {
      if (entry.id === 'AC-2') {
        entry.evidenceMode = 'ui';
        delete entry.unitEvidence;
        delete entry.coverage;
        entry.tests = ['fake'];
        entry.screenshots = [];
        entry.status = 'verified';
      }
    }
    await writeFile(result.manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    const check = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'stripped-sha',
      specPath: 'spec.md',
    });
    expect(check.ok).toBe(false);
    const joined = check.unitEvidenceMismatches.join(' ');
    expect(joined).toContain('evidence mode mismatch');
    expect(joined).toContain('logic entry without a unitEvidence record');
  });

  it('rejects a manifest whose recorded specification hash no longer matches, and honors an explicit spec', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'spec-sha',
    });

    const specPath = path.join(dir, 'spec.md');
    const original = await readFile(specPath, 'utf8');
    await writeFile(specPath, `${original}\n<!-- edited after the manifest was generated -->\n`, 'utf8');

    const edited = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'spec-sha',
      specPath: 'spec.md',
    });
    expect(edited.ok).toBe(false);
    expect(edited.unitEvidenceMismatches.join(' ')).toContain('Specification sha256 mismatch');

    await writeFile(specPath, original, 'utf8');
    const restored = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'spec-sha',
      specPath: 'spec.md',
    });
    expect(restored.ok).toBe(true);
  });

  it('ignores a decoy specification recorded in the manifest and requires a readable pinned spec', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'decoy-sha',
    });

    // A decoy specification that declares the logic criterion as ui.
    const decoy = `# Decoy\n\n## Acceptance Criteria\n\n- **AC-1**: The dashboard renders the money summary table.\n- **AC-2**: Currency amounts are rounded half-up to two decimals.\n`;
    await writeFile(path.join(dir, 'decoy.md'), decoy, 'utf8');
    const decoyBytes = Buffer.from(decoy, 'utf8');
    const raw = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
      specPath: string;
      specSha256?: string;
      entries: Array<Record<string, unknown>>;
    };
    raw.specPath = 'decoy.md';
    raw.specSha256 = createHash('sha256').update(decoyBytes).digest('hex');
    const decoyEntry = raw.entries.find((entry) => entry.id === 'AC-2');
    if (decoyEntry) {
      decoyEntry.evidenceMode = 'ui';
      delete decoyEntry.unitEvidence;
      delete decoyEntry.coverage;
      decoyEntry.status = 'verified';
      decoyEntry.tests = ['fake'];
    }
    await writeFile(result.manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    // The pinned specification is the real one: the decoy in the manifest is ignored.
    const pinned = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'decoy-sha',
      specPath: 'spec.md',
    });
    expect(pinned.ok).toBe(false);
    expect(pinned.unitEvidenceMismatches.join(' ')).toContain('evidence mode mismatch');
    expect(pinned.unitEvidenceMismatches.join(' ')).toContain('Specification sha256 mismatch');

    // Without a pinned specification the check refuses to verify unit evidence.
    const unpinned = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'decoy-sha',
    });
    expect(unpinned.ok).toBe(false);
    expect(unpinned.unitEvidenceMismatches.join(' ')).toContain('--spec <path>');

    // A pinned specification that does not exist must fail instead of falling back.
    const missing = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'decoy-sha',
      specPath: 'does-not-exist.md',
    });
    expect(missing.ok).toBe(false);
  });
});
