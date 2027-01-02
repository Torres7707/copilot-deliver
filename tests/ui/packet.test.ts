import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  readSealedUiPacket,
  readUiCurrentPointer,
  sealUiPacket,
  verifyUiPacketAttachments,
  writeUiCurrentPointer,
  writeUiRoundReport,
  type UiPacketDocument,
} from '../../src/ui/packet.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { uiPacketPath } from '../../src/ui/scope.js';

const SCOPE = 's-0123456789abcdef';
const RUN_ID = 'run-01J-t13-packet';
const EVIDENCE_DIR = '.copilot-deliver/evidence';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});

async function makeRepo(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-t13-packet-'));
  const root = await realpath(raw);
  tempDirs.push(root);
  return root;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function baseDocument(overrides: Partial<UiPacketDocument> = {}): UiPacketDocument {
  return {
    schemaVersion: 'ui-packet-v1',
    runId: RUN_ID,
    scope: SCOPE,
    round: 1,
    commitSha: 'a'.repeat(40),
    treeSha: 'b'.repeat(40),
    baseSha: 'c'.repeat(40),
    startHead: 'c'.repeat(40),
    spec: {
      path: 'docs/specs/order-export.md',
      sha256: 'd'.repeat(64),
      action: 'adopt',
    },
    links: { report: 'report.md', attachments: 'attachments/', evidence: 'evidence.json' },
    acs: [
      {
        id: 'AC-1',
        mode: 'ui',
        status: 'verified',
        testFile: 'tests/ui/order-export.test.ts',
        testCase: 'renders the summary bar',
        viewport: '1440x900',
      },
    ],
    attachments: [],
    gates: [{ name: 'verify', ok: true }],
    exceptions: [],
    risks: ['no push or PR was created'],
    rollback: 'Revert the delivery commit and rerun the frozen gates.',
    unverified: [],
    generatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('T13 sealed review packet', { timeout: 30_000 }, () => {
  it('seals at the canonical path and returns the digest of the final bytes', async () => {
    const root = await makeRepo();
    const document = baseDocument();
    const sealed = await sealUiPacket({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      document,
    });

    const expectedPath = uiPacketPath(root, EVIDENCE_DIR, SCOPE, RUN_ID, 1);
    expect(sealed.path).toBe(expectedPath);
    expect(sealed.relativePath).toBe(
      `${EVIDENCE_DIR}/ui-v1/${SCOPE}/${RUN_ID}/round-1/packet.json`,
    );

    const bytes = await readFile(expectedPath);
    expect(sealed.sha256).toBe(sha256(bytes));
    expect(sealed.bytes).toBe(bytes.byteLength);

    // The digest is computed over the final sealed bytes and never lives inside the packet.
    expect(bytes.toString('utf8')).not.toContain(sealed.sha256);
    const parsed = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    expect(Object.keys(parsed)).not.toContain('sha256');
    expect(Object.keys(parsed)).not.toContain('digest');
  });

  it('refuses a packet that embeds its own digest', async () => {
    const root = await makeRepo();
    const document = {
      ...baseDocument(),
      sha256: 'e'.repeat(64),
    } as unknown as UiPacketDocument;

    await expect(
      sealUiPacket({
        repoRoot: root,
        evidenceOutputDir: EVIDENCE_DIR,
        scope: SCOPE,
        runId: RUN_ID,
        round: 1,
        document,
      }),
    ).rejects.toMatchObject({
      reasonCode: 'POLICY_FORBIDDEN_FIELD',
      exitCode: 2,
    });
  });

  it('refuses handoff parameters persisted inside the packet', async () => {
    const root = await makeRepo();
    const document = {
      ...baseDocument(),
      handoff: { agent: 'deliver-verifier', model: 'some-model' },
    } as unknown as UiPacketDocument;

    await expect(
      sealUiPacket({
        repoRoot: root,
        evidenceOutputDir: EVIDENCE_DIR,
        scope: SCOPE,
        runId: RUN_ID,
        round: 1,
        document,
      }),
    ).rejects.toBeInstanceOf(UiProtocolError);
  });

  it('keeps the round directory immutable and replays identical bytes', async () => {
    const root = await makeRepo();
    const document = baseDocument();
    const first = await sealUiPacket({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      document,
    });
    const replay = await sealUiPacket({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      document,
    });
    expect(replay.sha256).toBe(first.sha256);

    await expect(
      sealUiPacket({
        repoRoot: root,
        evidenceOutputDir: EVIDENCE_DIR,
        scope: SCOPE,
        runId: RUN_ID,
        round: 1,
        document: baseDocument({ commitSha: 'f'.repeat(40) }),
      }),
    ).rejects.toMatchObject({ reasonCode: 'POLICY_REFUSED', exitCode: 2 });
  });

  it('writes the packet digest outside the packet, in the round report', async () => {
    const root = await makeRepo();
    const sealed = await sealUiPacket({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      document: baseDocument(),
    });
    const reportPath = await writeUiRoundReport({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      document: sealed.document,
      packetSha256: sealed.sha256,
      packetRelativePath: sealed.relativePath,
    });
    const report = await readFile(reportPath, 'utf8');
    expect(report).toContain(sealed.sha256);
    expect(report).toContain('AC-1');
    const packetBytes = await readFile(sealed.path, 'utf8');
    expect(packetBytes).not.toContain(sealed.sha256);
  });

  it('keeps the round report immutable and refuses different bytes', async () => {
    const root = await makeRepo();
    const sealed = await sealUiPacket({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      document: baseDocument(),
    });
    const reportOptions = {
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      document: sealed.document,
      packetSha256: sealed.sha256,
      packetRelativePath: sealed.relativePath,
    };
    const firstPath = await writeUiRoundReport(reportOptions);
    const original = await readFile(firstPath, 'utf8');
    const replayPath = await writeUiRoundReport(reportOptions);
    expect(replayPath).toBe(firstPath);
    expect(await readFile(firstPath, 'utf8')).toBe(original);

    await expect(
      writeUiRoundReport({
        ...reportOptions,
        document: baseDocument({ commitSha: 'f'.repeat(40) }),
      }),
    ).rejects.toMatchObject({ reasonCode: 'POLICY_REFUSED', exitCode: 2 });
    await expect(
      writeUiRoundReport({ ...reportOptions, packetSha256: 'e'.repeat(64) }),
    ).rejects.toMatchObject({ reasonCode: 'POLICY_REFUSED', exitCode: 2 });
    expect(await readFile(firstPath, 'utf8')).toBe(original);
  });

  it('refuses an absolute evidenceOutputDir outside repoRoot for packet and report', async () => {
    const root = await makeRepo();
    const outside = await makeRepo();
    await expect(
      sealUiPacket({
        repoRoot: root,
        evidenceOutputDir: outside,
        scope: SCOPE,
        runId: RUN_ID,
        round: 1,
        document: baseDocument(),
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      writeUiRoundReport({
        repoRoot: root,
        evidenceOutputDir: outside,
        scope: SCOPE,
        runId: RUN_ID,
        round: 1,
        document: baseDocument(),
        packetSha256: 'e'.repeat(64),
        packetRelativePath: 'packet.json',
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses a symlinked ancestor beneath repoRoot for packet and report', async () => {
    const root = await makeRepo();
    const outside = await makeRepo();
    await symlink(outside, path.join(root, 'linked-evidence'));
    await expect(
      sealUiPacket({
        repoRoot: root,
        evidenceOutputDir: 'linked-evidence',
        scope: SCOPE,
        runId: RUN_ID,
        round: 1,
        document: baseDocument(),
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      writeUiRoundReport({
        repoRoot: root,
        evidenceOutputDir: 'linked-evidence',
        scope: SCOPE,
        runId: RUN_ID,
        round: 1,
        document: baseDocument(),
        packetSha256: 'e'.repeat(64),
        packetRelativePath: 'packet.json',
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    expect(await readdir(outside)).toEqual([]);
  });

  it('reports missing and tampered attachments so the AC stays unverified', async () => {
    const root = await makeRepo();
    const attachmentsDir = path.join(
      root,
      EVIDENCE_DIR,
      'ui-v1',
      SCOPE,
      RUN_ID,
      'round-1',
      'attachments',
    );
    await mkdir(attachmentsDir, { recursive: true });
    await writeFile(path.join(attachmentsDir, 'shot.png'), 'not-the-expected-bytes', 'utf8');

    const check = await verifyUiPacketAttachments({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      attachments: [
        { path: 'attachments/shot.png', sha256: '1'.repeat(64), kind: 'screenshot' },
        { path: 'attachments/missing.png', sha256: '2'.repeat(64), kind: 'screenshot' },
      ],
    });
    expect(check.ok).toBe(false);
    expect(check.missing).toEqual(['attachments/missing.png']);
    expect(check.mismatched).toEqual(['attachments/shot.png']);
  });

  it('reads back the sealed packet and detects an external digest mismatch', async () => {
    const root = await makeRepo();
    const sealed = await sealUiPacket({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      document: baseDocument(),
    });
    const read = await readSealedUiPacket({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 1,
      expectedSha256: sealed.sha256,
    });
    expect(read?.sha256).toBe(sealed.sha256);
    expect(read?.document.acs[0]?.id).toBe('AC-1');

    await expect(
      readSealedUiPacket({
        repoRoot: root,
        evidenceOutputDir: EVIDENCE_DIR,
        scope: SCOPE,
        runId: RUN_ID,
        round: 1,
        expectedSha256: '9'.repeat(64),
      }),
    ).rejects.toMatchObject({ reasonCode: 'SHA_MISMATCH', exitCode: 2 });

    const missing = await readSealedUiPacket({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: 'run-01J-t13-other',
      round: 1,
    });
    expect(missing).toBeNull();
  });

  it('treats the current pointer as a validated cache only', async () => {
    const root = await makeRepo();
    await writeUiCurrentPointer({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      round: 2,
      packet: { path: 'packet.json', sha256: 'a'.repeat(64) },
      now: '2027-01-01T00:00:00.000Z',
    });
    const pointer = await readUiCurrentPointer({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(pointer?.round).toBe(2);

    const pointerPath = path.join(
      root,
      EVIDENCE_DIR,
      'ui-v1',
      SCOPE,
      RUN_ID,
      'current.json',
    );
    await writeFile(pointerPath, '{"runId":"other"}\n', 'utf8');
    const invalid = await readUiCurrentPointer({
      repoRoot: root,
      evidenceOutputDir: EVIDENCE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(invalid).toBeNull();
  });
});
