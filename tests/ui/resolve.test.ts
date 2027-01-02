import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  assertFreshUiRun,
  checkUiRunInvalidation,
  isActiveUiRun,
  resolveUiCandidates,
  selectUiApprovalCandidate,
  uiResultKindForCandidate,
  uiTrustForCandidate,
} from '../../src/ui/resolve.js';
import { reanchorUiRun, runUiNext } from '../../src/ui/next.js';
import { uiRunFilePath } from '../../src/ui/scope.js';
import { loadUiRunState, listUiRunStates } from '../../src/ui/store.js';
import {
  SPEC_SHA,
  STATE_DIR,
  cleanupTempDirs,
  expectUiError,
  makeApprovalResolver,
  makeUiRepo,
  readyPreflight,
  readJsonFile,
  readUiStateFiles,
  seedRun,
  sha256Hex,
  trustedCandidate,
  writeSpec,
} from './resolve-helpers.js';

afterEach(cleanupTempDirs);

describe('T06 read-only candidate resolution and selection', () => {
  it('returns no candidate without auto-selection when no policy and no specPath', async () => {
    const repo = await makeUiRepo();
    const approval = makeApprovalResolver({ candidates: [] });
    const resolved = await resolveUiCandidates({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });

    expect(resolved.kind).toBe('no_candidate');
    expect(await readUiStateFiles(repo.root)).toEqual([]);
  });

  it('selects a single ui_trusted candidate and keeps verified_registry trust', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const resolved = await resolveUiCandidates({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });

    expect(resolved.kind).toBe('selected');
    if (resolved.kind !== 'selected') {
      throw new Error('expected selected');
    }
    expect(resolved.candidate.origin).toBe('ui_trusted');
    expect(uiTrustForCandidate(resolved.candidate)).toEqual({
      approvalSource: 'trusted_registry',
      provenance: 'verified_registry',
      writeMode: 'none',
      independentPassEnabled: false,
    });
    expect(uiResultKindForCandidate(resolved.candidate)).toBe('in_progress');
  });

  it('lists multiple candidates with name, origin and short digest once and never guesses', async () => {
    const candidates = [
      trustedCandidate('docs/specs/order-export.md', SPEC_SHA),
      trustedCandidate('docs/specs/order-export.md', SPEC_SHA),
      trustedCandidate('docs/specs/order-import.md', 'b'.repeat(64)),
    ];
    const selection = selectUiApprovalCandidate(candidates);
    expect(selection.kind).toBe('multiple_candidates');

    const repo = await makeUiRepo();
    const approval = makeApprovalResolver({ baseSha: repo.head, candidates });
    const resolved = await resolveUiCandidates({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });

    expect(resolved.kind).toBe('multiple_candidates');
    if (resolved.kind !== 'multiple_candidates') {
      throw new Error('expected multiple_candidates');
    }
    expect(resolved.choices).toHaveLength(3);
    expect(resolved.choices[0]?.label).toContain('docs/specs/order-export.md');
    expect(resolved.choices[0]?.label).toContain(SPEC_SHA.slice(0, 8));
    expect(resolved.choices[0]?.label?.match(new RegExp(SPEC_SHA.slice(0, 8)))).toHaveLength(1);
    expect(resolved.choices[1]?.label).toBe(resolved.choices[0]?.label);
    expect(resolved.choices[2]?.label).toContain('docs/specs/order-import.md');
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'MULTIPLE_CANDIDATES',
      0,
    );
    expect(await readUiStateFiles(repo.root)).toEqual([]);
    expect(approval.calls.length).toBe(2);
  });

  it('selects an explicit specPath and refuses an unregistered path', async () => {
    const candidates = [
      trustedCandidate('docs/specs/order-export.md', SPEC_SHA),
      trustedCandidate('docs/specs/order-import.md', 'b'.repeat(64)),
    ];
    const selected = selectUiApprovalCandidate(candidates, 'docs/specs/order-import.md');
    expect(selected.kind).toBe('selected');
    if (selected.kind === 'selected') {
      expect(selected.candidate.specDigest).toBe('b'.repeat(64));
    }
    await expectUiError(
      (async () => selectUiApprovalCandidate(candidates, 'docs/specs/missing.md'))(),
      'SPEC_NOT_REGISTERED',
      2,
    );
  });
});

describe('T06 three-state policy boundaries', () => {
  it('propagates State B refusal for a new request without creating any state or lock', async () => {
    const repo = await makeUiRepo();
    const approval = makeApprovalResolver({ candidates: [] });
    approval.setError(
      new UiProtocolError('Policy exists but is invalid', {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { state: 'B' },
      }),
    );

    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
      (err) => {
        expect(err.details).toEqual({ state: 'B' });
      },
    );
    expect(await readUiStateFiles(repo.root)).toEqual([]);
    const lockPath = path.join(
      repo.root,
      '.git',
      'copilot-deliver',
      'ui-v1',
      'worktree.lock',
    );
    await expect(readJsonFile(lockPath)).rejects.toThrow();
  });

  it('forbids legacy explicit when ui.requireTrustedApproval is true but allows verified_registry', async () => {
    const repo = await makeUiRepo();
    const specSha = await writeSpec(repo.root);
    const legacy = {
      specPath: 'docs/specs/order-export.md',
      specDigest: specSha,
      origin: 'legacy_explicit' as const,
    };
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [legacy],
    });
    (approval.resolution.config as unknown as Record<string, unknown>).ui = {
      requireTrustedApproval: true,
    };
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        specPath: legacy.specPath,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
    );
    expect(await readUiStateFiles(repo.root)).toEqual([]);

    approval.setResolution({
      candidates: [trustedCandidate(legacy.specPath, specSha)],
    });
    const envelope = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      specPath: legacy.specPath,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(envelope.trust.provenance).toBe('verified_registry');
    expect(envelope.reasonCode).toBe('TRUSTED_SPEC_REGISTERED');
  });

  it('does not auto-select a legacy candidate when specPath is omitted and never grants approval', async () => {
    const repo = await makeUiRepo();
    const specSha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [
        {
          specPath: 'docs/specs/order-export.md',
          specDigest: specSha,
          origin: 'legacy_explicit',
        },
      ],
    });
    const resolved = await resolveUiCandidates({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(resolved.kind).toBe('no_candidate');
  });

  it('refuses UI preflight blockers before creating any run', async () => {
    const repo = await makeUiRepo();
    const approval = makeApprovalResolver({ baseSha: repo.head });
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: async () => ({
          ok: false,
          ready: false,
          staticReadiness: { blockers: ['ui-hooks-config'] },
        }),
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
    );
    expect(await readUiStateFiles(repo.root)).toEqual([]);
  });
});

describe('T06 read-only freshness checks and stale persistence', () => {
  it('detects spec byte drift without writing state, then persists stale and refuses exit 2', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const run = await seedRun(repo.root, repo.scope.scope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: repo.head,
      expectedHead: repo.head,
    });
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });

    const fresh = await checkUiRunInvalidation({
      cwd: repo.root,
      stateDir: STATE_DIR,
      run,
      resolveApproval: approval.resolveApproval,
    });
    expect(fresh.fresh).toBe(true);
    expect(await readUiStateFiles(repo.root)).toHaveLength(1);

    await writeFile(
      path.join(repo.root, 'docs/specs/order-export.md'),
      '# Order Export\n\n## AC-1\nChanged.\n',
      'utf8',
    );
    const before = await readJsonFile(
      uiRunFilePath(repo.root, STATE_DIR, repo.scope.scope, run.runId),
    );
    const drift = await checkUiRunInvalidation({
      cwd: repo.root,
      stateDir: STATE_DIR,
      run,
      resolveApproval: approval.resolveApproval,
    });
    expect(drift.fresh).toBe(false);
    expect(
      await readJsonFile(uiRunFilePath(repo.root, STATE_DIR, repo.scope.scope, run.runId)),
    ).toEqual(before);

    await expectUiError(
      assertFreshUiRun({
        cwd: repo.root,
        stateDir: STATE_DIR,
        run,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
    );
    const rawStale = await readJsonFile(
      uiRunFilePath(repo.root, STATE_DIR, repo.scope.scope, run.runId),
    );
    expect(rawStale.phase).toBe('stale');
    expect(JSON.stringify(rawStale.invalidation)).toContain('spec bytes drift');
    const stale = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(stale?.invalidation.length).toBeGreaterThan(0);
    expect(stale?.receiptRefs).toEqual([]);
    expect(stale?.review).toBeUndefined();
    expect(isActiveUiRun(stale)).toBe(false);
  });

  it('detects policy digest and baseline drift through the injected resolver', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const run = await seedRun(repo.root, repo.scope.scope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: repo.head,
      expectedHead: repo.head,
    });
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });

    approval.setResolution({ policyDigest: 'policy-digest-2' });
    const policyDrift = await checkUiRunInvalidation({
      cwd: repo.root,
      stateDir: STATE_DIR,
      run,
      resolveApproval: approval.resolveApproval,
    });
    expect(policyDrift.fresh).toBe(false);
    if (!policyDrift.fresh) {
      expect(policyDrift.reasons).toContain('policy digest drift');
    }

    approval.setResolution({ policyDigest: 'policy-digest-1', baseSha: 'f'.repeat(40) });
    const baseDrift = await checkUiRunInvalidation({
      cwd: repo.root,
      stateDir: STATE_DIR,
      run,
      resolveApproval: approval.resolveApproval,
    });
    expect(baseDrift.fresh).toBe(false);
    if (!baseDrift.fresh) {
      expect(baseDrift.reasons).toContain('baseline drift');
    }
  });

  it('invalidates pending_verifier after packet reference change, then re-anchors without reusing evidence', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const run = await seedRun(repo.root, repo.scope.scope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: repo.head,
      startHead: repo.head,
      expectedHead: repo.head,
      phase: 'pending_verifier',
      status: 'running',
      stage: 'stage-3-verify',
      review: {
        deterministic: 'pass',
        modelIdentity: 'unknown',
        receipt: 'missing',
        overall: 'pending',
        packetSha256: sha256Hex('packet-before\n'),
      },
      receiptRefs: ['receipt-old'],
    });

    const packetDir = path.join(
      repo.root,
      '.copilot-deliver',
      'evidence',
      'ui-v1',
      repo.scope.scope,
      run.runId,
      'round-1',
    );
    const { mkdir } = await import('node:fs/promises');
    await mkdir(packetDir, { recursive: true });
    await writeFile(path.join(packetDir, 'packet.json'), 'packet-before\n', 'utf8');

    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    approval.resolution.config.evidence.outputDir = '.copilot-deliver/evidence';

    const freshBefore = await checkUiRunInvalidation({
      cwd: repo.root,
      stateDir: STATE_DIR,
      run,
      resolveApproval: approval.resolveApproval,
    });
    expect(freshBefore.fresh ? [] : (freshBefore as { reasons: string[] }).reasons).toEqual([]);
    expect(freshBefore.fresh).toBe(true);

    await writeFile(path.join(packetDir, 'packet.json'), 'packet-after\n', 'utf8');
    await expectUiError(
      assertFreshUiRun({
        cwd: repo.root,
        stateDir: STATE_DIR,
        run,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
    );
    const stale = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(stale?.review).toBeUndefined();
    expect(stale?.receiptRefs).toEqual([]);

    await expectUiError(
      reanchorUiRun({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'ACTIVE_RUN',
      2,
    );
    const reanchored = await reanchorUiRun({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      redeliver: true,
      resolveApproval: approval.resolveApproval,
    });
    expect(reanchored.runId).not.toBe(run.runId);
    expect(reanchored.phase).toBe('stage0');
    expect(reanchored.rev).toBe(1);
    // Verified-registry approval may be re-established from the current trusted registry;
    // the stale run's review evidence, receipts, round and branch binding are never reused.
    expect(reanchored.facts.specSha256).toBe(sha);
    expect(reanchored.facts.approvalRef).toBe(`trusted:docs/specs/order-export.md@${sha}`);
    const newState = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: reanchored.scope,
      runId: reanchored.runId ?? 'missing',
    });
    expect(newState?.origin).toBe('ui_trusted');
    expect(newState?.review).toBeUndefined();
    expect(newState?.receiptRefs).toEqual([]);
    expect(newState?.branchBinding).toBeUndefined();
    expect(newState?.invalidation).toEqual([]);
    expect(newState?.rev).toBe(1);
    expect(
      (await listUiRunStates({ repoRoot: repo.root, stateDir: STATE_DIR, scope: repo.scope.scope }))
        .map((entry) => entry.phase),
    ).toEqual(['stale']);
    expect(
      (await listUiRunStates({ repoRoot: repo.root, stateDir: STATE_DIR, scope: reanchored.scope }))
        .map((entry) => entry.phase),
    ).toEqual(['stage0']);
  });

  it('resumes repeated next calls with the same run and rev without creating duplicates', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const first = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    const second = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(second.runId).toBe(first.runId);
    expect(second.rev).toBe(first.rev);
    expect(second.phase).toBe('stage0');
    expect(second.nextAction).toBe('stage0_verdict');
    expect(await readUiStateFiles(repo.root)).toHaveLength(1);
  });

  it('requires explicit redeliver generation for a new run after stale', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const run = await seedRun(repo.root, repo.scope.scope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: repo.head,
      phase: 'stale',
    });
    expect(run.phase).toBe('stale');
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    await expectUiError(
      reanchorUiRun({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'ACTIVE_RUN',
      2,
    );
    const redelivered = await reanchorUiRun({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      redeliver: true,
      resolveApproval: approval.resolveApproval,
    });
    const fresh = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: redelivered.scope,
      runId: redelivered.runId ?? '',
    });
    expect(fresh?.phase).toBe('stage0');
    expect(fresh?.review).toBeUndefined();
    expect(fresh?.receiptRefs).toEqual([]);
    expect(fresh?.branchBinding).toBeUndefined();
  });
});
