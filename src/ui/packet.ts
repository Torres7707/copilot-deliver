import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { UiProtocolError } from './protocol.js';
import {
  assertNoSelfDigestOrHandoffParams,
  parseUiPacketDocument,
  serializeUiPacketDocument,
  type UiPacketAttachment,
  type UiPacketDocument,
} from './packet-document.js';
import {
  uiCurrentPointerPath,
  uiPacketPath,
  uiReportPath,
  uiRoundDir,
} from './scope.js';
import { atomicWriteFile, atomicWriteJson, readFileIfExists } from './store-atomic.js';

export * from './packet-document.js';

export interface UiPacketTarget {
  repoRoot: string;
  evidenceOutputDir: string;
  scope: string;
  runId: string;
  round: number;
}

export interface SealedUiPacket {
  /** Absolute path of the sealed `packet.json`. */
  path: string;
  /** Repo-relative POSIX path of the sealed packet. */
  relativePath: string;
  /** SHA-256 over the final sealed bytes; written outside the packet. */
  sha256: string;
  bytes: number;
  roundDir: string;
  document: UiPacketDocument;
}

export function computeUiPacketDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function toRepoRelative(repoRoot: string, target: string): string {
  const relative = path.relative(path.resolve(repoRoot), target);
  return relative.split(path.sep).join('/');
}

/**
 * Seals the immutable round packet. The digest is computed over the final bytes after
 * sealing and returned to the caller; it is never written inside the packet.
 */
export async function sealUiPacket(
  options: UiPacketTarget & { document: UiPacketDocument },
): Promise<SealedUiPacket> {
  assertNoSelfDigestOrHandoffParams(options.document);
  const roundDir = uiRoundDir(
    options.repoRoot,
    options.evidenceOutputDir,
    options.scope,
    options.runId,
    options.round,
  );
  const packetPath = uiPacketPath(
    options.repoRoot,
    options.evidenceOutputDir,
    options.scope,
    options.runId,
    options.round,
  );
  const bytes = serializeUiPacketDocument(options.document);
  const existing = await readFileIfExists(packetPath, {
    rootDir: options.repoRoot,
    label: 'sealed packet',
  });
  if (existing !== null) {
    if (existing === bytes.toString('utf8')) {
      return {
        path: packetPath,
        relativePath: toRepoRelative(options.repoRoot, packetPath),
        sha256: computeUiPacketDigest(Buffer.from(existing, 'utf8')),
        bytes: Buffer.byteLength(existing, 'utf8'),
        roundDir,
        document: options.document,
      };
    }
    throw new UiProtocolError(
      `Round ${options.round} packet is immutable and already sealed with different bytes`,
      {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { packetPath, round: options.round },
      },
    );
  }
  await atomicWriteFile(packetPath, bytes.toString('utf8'), {
    rootDir: options.repoRoot,
    label: 'sealed packet',
  });
  const finalBytes = await readFile(packetPath);
  return {
    path: packetPath,
    relativePath: toRepoRelative(options.repoRoot, packetPath),
    sha256: computeUiPacketDigest(finalBytes),
    bytes: finalBytes.byteLength,
    roundDir,
    document: options.document,
  };
}

/** Reads a sealed packet and re-computes the digest over the final bytes on disk. */
export async function readSealedUiPacket(
  options: UiPacketTarget & { expectedSha256?: string },
): Promise<SealedUiPacket | null> {
  const packetPath = uiPacketPath(
    options.repoRoot,
    options.evidenceOutputDir,
    options.scope,
    options.runId,
    options.round,
  );
  const raw = await readFileIfExists(packetPath, {
    rootDir: options.repoRoot,
    label: 'sealed packet',
  });
  if (raw === null) {
    return null;
  }
  const bytes = Buffer.from(raw, 'utf8');
  const digest = computeUiPacketDigest(bytes);
  if (options.expectedSha256 !== undefined && options.expectedSha256 !== digest) {
    throw new UiProtocolError('Sealed packet digest does not match the recorded external digest', {
      reasonCode: 'SHA_MISMATCH',
      exitCode: 2,
      details: {
        packetPath,
        expectedSha256: options.expectedSha256,
        actualSha256: digest,
      },
    });
  }
  let document: UiPacketDocument;
  try {
    document = parseUiPacketDocument(JSON.parse(bytes.toString('utf8')) as unknown);
  } catch (err) {
    if (err instanceof UiProtocolError) {
      throw err;
    }
    throw new UiProtocolError('Sealed packet is not valid JSON', {
      reasonCode: 'PARSE_ERROR',
      exitCode: 1,
      details: { packetPath },
      cause: err,
    });
  }
  return {
    path: packetPath,
    relativePath: toRepoRelative(options.repoRoot, packetPath),
    sha256: digest,
    bytes: bytes.byteLength,
    roundDir: uiRoundDir(
      options.repoRoot,
      options.evidenceOutputDir,
      options.scope,
      options.runId,
      options.round,
    ),
    document,
  };
}

export interface UiPacketAttachmentCheck {
  ok: boolean;
  missing: string[];
  mismatched: string[];
}

/**
 * Verifies every referenced attachment exists in the immutable round directory with the
 * recorded SHA-256. A missing attachment leaves the affected AC unverified.
 */
export async function verifyUiPacketAttachments(input: {
  repoRoot: string;
  evidenceOutputDir: string;
  scope: string;
  runId: string;
  round: number;
  attachments: readonly UiPacketAttachment[];
}): Promise<UiPacketAttachmentCheck> {
  const roundDir = uiRoundDir(
    input.repoRoot,
    input.evidenceOutputDir,
    input.scope,
    input.runId,
    input.round,
  );
  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const attachment of input.attachments) {
    // Attachment paths are relative to the immutable round directory (`attachments/...`).
    const target = path.resolve(roundDir, attachment.path);
    const relative = path.relative(roundDir, target);
    if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
      missing.push(attachment.path);
      continue;
    }
    // Attachments are binary: the digest is always computed over the raw bytes.
    let bytes: Buffer;
    try {
      const info = await lstat(target);
      if (!info.isFile()) {
        missing.push(attachment.path);
        continue;
      }
      bytes = await readFile(target);
    } catch {
      missing.push(attachment.path);
      continue;
    }
    if (computeUiPacketDigest(bytes) !== attachment.sha256) {
      mismatched.push(attachment.path);
    }
  }
  return {
    ok: missing.length === 0 && mismatched.length === 0,
    missing,
    mismatched,
  };
}

/** Deterministic per-AC report; the packet digest lives here, outside the packet. */
export function renderUiRoundReport(
  document: UiPacketDocument,
  packetSha256: string,
  packetRelativePath: string,
): string {
  const lines: string[] = [];
  lines.push(`# Delivery report ${document.runId} (round ${document.round})`);
  lines.push('');
  lines.push(`- scope: ${document.scope}`);
  lines.push(`- commit: ${document.commitSha}`);
  if (document.treeSha !== undefined) {
    lines.push(`- tree: ${document.treeSha}`);
  }
  if (document.baseSha !== undefined) {
    lines.push(`- baseline: ${document.baseSha}`);
  }
  lines.push(`- spec: ${document.spec.path} @ ${document.spec.sha256} (${document.spec.action})`);
  lines.push(`- packet: ${packetRelativePath}`);
  lines.push(`- packet sha256: ${packetSha256}`);
  lines.push('');
  lines.push('## Acceptance criteria');
  lines.push('');
  for (const ac of document.acs) {
    const detail = ac.testFile ?? '';
    lines.push(
      `- ${ac.id} [${ac.mode}] ${ac.status}${detail.length > 0 ? ` — ${detail}` : ''}`,
    );
    for (const reason of ac.reasons ?? []) {
      lines.push(`  - ${reason}`);
    }
  }
  lines.push('');
  lines.push('## Gates');
  lines.push('');
  for (const gate of document.gates) {
    lines.push(`- ${gate.ok ? 'pass' : 'fail'} ${gate.name}${gate.detail ? `: ${gate.detail}` : ''}`);
  }
  lines.push('');
  lines.push('## Exceptions');
  lines.push('');
  if (document.exceptions.length === 0) {
    lines.push('- none');
  } else {
    for (const item of document.exceptions) {
      lines.push(`- ${item}`);
    }
  }
  lines.push('');
  lines.push('## Risks');
  lines.push('');
  if (document.risks.length === 0) {
    lines.push('- none');
  } else {
    for (const item of document.risks) {
      lines.push(`- ${item}`);
    }
  }
  lines.push('');
  lines.push('## Rollback');
  lines.push('');
  lines.push(document.rollback);
  lines.push('');
  lines.push('## Unverified items');
  lines.push('');
  if (document.unverified.length === 0) {
    lines.push('- none');
  } else {
    for (const item of document.unverified) {
      lines.push(`- ${item}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

/** Writes the deterministic round report next to the sealed packet. */
export async function writeUiRoundReport(
  options: UiPacketTarget & {
    document: UiPacketDocument;
    packetSha256: string;
    packetRelativePath: string;
  },
): Promise<string> {
  const reportPath = uiReportPath(
    options.repoRoot,
    options.evidenceOutputDir,
    options.scope,
    options.runId,
    options.round,
  );
  const content = renderUiRoundReport(
    options.document,
    options.packetSha256,
    options.packetRelativePath,
  );
  const existing = await readFileIfExists(reportPath, {
    rootDir: options.repoRoot,
    label: 'ui round report',
  });
  if (existing !== null) {
    if (existing === content) {
      return reportPath;
    }
    throw new UiProtocolError(
      `Round ${options.round} report is immutable and already written with different bytes`,
      {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { reportPath, round: options.round },
      },
    );
  }
  await atomicWriteFile(reportPath, content, {
    rootDir: options.repoRoot,
    label: 'ui round report',
  });
  return reportPath;
}

export interface UiCurrentPointer {
  runId: string;
  scope: string;
  round: number;
  packet: { path: string; sha256: string };
  updatedAt: string;
}

/** Writes the pointer cache; it is a validated cache only, never the source of truth. */
export async function writeUiCurrentPointer(
  options: UiPacketTarget & { packet: { path: string; sha256: string }; now?: string },
): Promise<string> {
  const pointerPath = uiCurrentPointerPath(
    options.repoRoot,
    options.evidenceOutputDir,
    options.scope,
    options.runId,
  );
  const pointer: UiCurrentPointer = {
    runId: options.runId,
    scope: options.scope,
    round: options.round,
    packet: options.packet,
    updatedAt: options.now ?? new Date().toISOString(),
  };
  await atomicWriteJson(pointerPath, pointer, {
    rootDir: options.repoRoot,
    label: 'ui current pointer',
  });
  return pointerPath;
}

/** Reads the pointer cache and validates it; invalid cache content is ignored, not trusted. */
export async function readUiCurrentPointer(
  options: Pick<UiPacketTarget, 'repoRoot' | 'evidenceOutputDir' | 'scope' | 'runId'>,
): Promise<UiCurrentPointer | null> {
  const pointerPath = uiCurrentPointerPath(
    options.repoRoot,
    options.evidenceOutputDir,
    options.scope,
    options.runId,
  );
  const raw = await readFileIfExists(pointerPath, {
    rootDir: options.repoRoot,
    label: 'ui current pointer',
  });
  if (raw === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as UiCurrentPointer;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      parsed.runId !== options.runId ||
      parsed.scope !== options.scope ||
      typeof parsed.round !== 'number' ||
      typeof parsed.packet?.path !== 'string' ||
      !/^[0-9a-f]{64}$/.test(String(parsed.packet?.sha256))
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
