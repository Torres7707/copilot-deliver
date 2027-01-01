import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, open, readFile, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { UiProtocolError } from './protocol.js';

const execFileAsync = promisify(execFile);
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const BASE_REF_PATTERN = /^refs\/(remotes|heads)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export const LEGACY_POLICY_DIGEST = 'none';

export interface StatLike {
  uid: number;
  mode: number;
  nlink: number;
  dev: number;
  ino: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface VirtualNode {
  kind: 'file' | 'dir' | 'symlink';
  uid: number;
  mode: number;
  nlink: number;
  bytes?: Buffer;
  ino?: number;
}

export interface CommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Internal dependency surface for privilege-boundary tests; never exposed on the CLI. */
export interface PolicyProbe {
  platform: string;
  euid: number | undefined;
  uid: number | undefined;
  execPath: string;
  fixedPath: string;
  etcPath: string;
  etcCanonical: string;
  containerDetected?: boolean;
  capabilities?: string;
  lstat(target: string): Promise<StatLike>;
  readFileNoFollow(target: string): Promise<Buffer>;
  readTextFile?(target: string): Promise<string>;
  access?(target: string): Promise<boolean>;
  runCommand?(command: string, args: string[]): Promise<CommandOutput>;
}

export interface ExternalPolicyEntry {
  baseRef: string;
  reviewedCommit: string;
}

export interface ExternalPolicy {
  version: 1;
  worktrees: Record<string, ExternalPolicyEntry>;
}

export interface VerifiedExternalPolicy {
  policy: ExternalPolicy;
  digest: string;
  path: string;
}

export type PolicyReader = (worktreeKey: string) => Promise<VerifiedExternalPolicy | null>;

const ExternalPolicyEntrySchema = z
  .object({
    baseRef: z.string().regex(BASE_REF_PATTERN),
    reviewedCommit: z.string().regex(SHA_PATTERN),
  })
  .strict();

const ExternalPolicySchema = z
  .object({
    version: z.literal(1),
    worktrees: z.record(z.string().regex(/^w-[0-9a-f]{16}$/), ExternalPolicyEntrySchema),
  })
  .strict();

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

function refuse(message: string, reasonCode: 'TRUST_ANCHOR_MISMATCH' | 'POLICY_REFUSED', details?: Record<string, unknown>): never {
  throw new UiProtocolError(message, { reasonCode, exitCode: 2, details });
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertRootOwnedAndSafeMode(stat: StatLike, target: string, isFinal: boolean): void {
  if (stat.isSymbolicLink()) {
    refuse(`External policy path contains a symbolic link: ${target}`, 'TRUST_ANCHOR_MISMATCH', { target });
  }
  if (stat.uid !== 0) {
    refuse(`External policy component is not root-owned: ${target}`, 'TRUST_ANCHOR_MISMATCH', {
      target,
      uid: stat.uid,
    });
  }
  // Group/other write bits must be clear; root-owner write is allowed (0755 dirs / 0644 files).
  if ((stat.mode & 0o022) !== 0) {
    refuse(`External policy component is group/world writable: ${target}`, 'TRUST_ANCHOR_MISMATCH', {
      target,
      mode: stat.mode,
    });
  }
  if (isFinal) {
    if (!stat.isFile() || stat.nlink !== 1) {
      refuse(`External policy target must be a single-link regular file: ${target}`, 'TRUST_ANCHOR_MISMATCH', {
        target,
        nlink: stat.nlink,
      });
    }
  } else if (!stat.isDirectory()) {
    refuse(`External policy ancestor is not a directory: ${target}`, 'TRUST_ANCHOR_MISMATCH', { target });
  }
}

function fixedPathForPlatform(platform: string, etcCanonical: string): string {
  if (platform === 'darwin') {
    if (etcCanonical !== '/private/etc') {
      refuse('macOS /etc must resolve to canonical /private/etc', 'TRUST_ANCHOR_MISMATCH', {
        etcCanonical,
      });
    }
    return '/private/etc/copilot-deliver/trust.json';
  }
  if (platform === 'linux') {
    if (etcCanonical !== '/etc') {
      refuse('Linux /etc must resolve to canonical /etc', 'TRUST_ANCHOR_MISMATCH', { etcCanonical });
    }
    return '/etc/copilot-deliver/trust.json';
  }
  refuse(`Unsupported platform for external policy verification: ${platform}`, 'TRUST_ANCHOR_MISMATCH', {
    platform,
  });
}

async function assertCanonicEtc(etcPath: string, expected: string): Promise<void> {
  let canonical: string;
  try {
    canonical = await realpath(etcPath);
  } catch {
    refuse(`Unable to canonicalize ${etcPath}`, 'TRUST_ANCHOR_MISMATCH', { etcPath });
  }
  if (canonical !== expected) {
    refuse(`Unexpected /etc canonical alias: ${canonical}`, 'TRUST_ANCHOR_MISMATCH', {
      etcPath,
      canonical,
      expected,
    });
  }
}

async function assertTrustedExecutionEnvironment(probe: PolicyProbe): Promise<void> {
  if (probe.platform !== 'darwin' && probe.platform !== 'linux') {
    refuse(`Unsupported execution platform: ${probe.platform}`, 'TRUST_ANCHOR_MISMATCH', {
      platform: probe.platform,
    });
  }
  if (probe.euid === undefined || probe.uid === undefined || probe.euid === 0 || probe.uid === 0) {
    refuse('External policy requires a non-root effective agent', 'TRUST_ANCHOR_MISMATCH', {
      euid: probe.euid,
      uid: probe.uid,
    });
  }
  try {
    const execStat = await probe.lstat(probe.execPath);
    if (!execStat.isFile() || (execStat.mode & 0o6000) !== 0) {
      refuse('Agent executable must not be setuid/setgid', 'TRUST_ANCHOR_MISMATCH', {
        execPath: probe.execPath,
        mode: execStat.mode,
      });
    }
  } catch {
    refuse('Unable to inspect agent executable privilege boundary', 'TRUST_ANCHOR_MISMATCH', {
      execPath: probe.execPath,
    });
  }

  const dockerenv = probe.access ? await probe.access('/.dockerenv') : false;
  let cgroupContainer = false;
  if (probe.readTextFile) {
    try {
      const cgroup = await probe.readTextFile('/proc/1/cgroup');
      cgroupContainer = /(docker|kubepods|containerd|lxc)/i.test(cgroup);
    } catch {
      cgroupContainer = false;
    }
  }
  if (dockerenv || probe.containerDetected === true || cgroupContainer) {
    refuse('Container execution cannot prove an independent admin privilege boundary', 'TRUST_ANCHOR_MISMATCH');
  }

  if (probe.platform === 'linux' && probe.readTextFile) {
    try {
      const status = await probe.readTextFile('/proc/self/status');
      const capEff = /^CapEff:\s*([0-9a-fA-F]+)/m.exec(status)?.[1] ?? '0';
      const capPrm = /^CapPrm:\s*([0-9a-fA-F]+)/m.exec(status)?.[1] ?? '0';
      if (!/^0+$/.test(capEff) || !/^0+$/.test(capPrm)) {
        refuse('Process capabilities cannot prove an independent privilege boundary', 'TRUST_ANCHOR_MISMATCH', {
          capEff,
          capPrm,
        });
      }
    } catch {
      refuse('Unable to inspect process capabilities', 'TRUST_ANCHOR_MISMATCH');
    }
  }
}

async function readPolicyChain(
  probe: PolicyProbe,
  fixedPath: string,
): Promise<{ bytes: Buffer; digest: string; stats: StatLike[] } | null> {
  const segments = fixedPath.split('/').filter((segment) => segment.length > 0);
  const paths: string[] = [];
  let current = '';
  for (const segment of segments) {
    current = `${current}/${segment}`;
    paths.push(current);
  }
  const stats: StatLike[] = [];
  for (let index = 0; index < paths.length; index += 1) {
    const target = paths[index] ?? '';
    let info: StatLike;
    try {
      info = await probe.lstat(target);
    } catch (err) {
      if (isEnoent(err)) {
        return null;
      }
      refuse(`Unable to inspect external policy component: ${target}`, 'TRUST_ANCHOR_MISMATCH', {
        target,
      });
    }
    assertRootOwnedAndSafeMode(info, target, index === paths.length - 1);
    stats.push(info);
  }
  const finalPath = paths[paths.length - 1] ?? fixedPath;
  let bytes: Buffer;
  try {
    bytes = await probe.readFileNoFollow(finalPath);
  } catch (err) {
    if (isEnoent(err)) {
      return null;
    }
    refuse(`Unable to read external policy file: ${finalPath}`, 'TRUST_ANCHOR_MISMATCH', {
      finalPath,
    });
  }
  // Re-check every chain component after the read to detect symlink/permission swaps.
  for (let index = 0; index < paths.length; index += 1) {
    const target = paths[index] ?? '';
    let after: StatLike;
    try {
      after = await probe.lstat(target);
    } catch {
      refuse(`External policy component changed during read: ${target}`, 'TRUST_ANCHOR_MISMATCH', {
        target,
      });
    }
    const before = stats[index];
    if (
      !before ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.uid !== before.uid ||
      after.mode !== before.mode ||
      after.nlink !== before.nlink
    ) {
      refuse(`External policy component changed during read: ${target}`, 'TRUST_ANCHOR_MISMATCH', {
        target,
      });
    }
  }
  return { bytes, digest: sha256Hex(bytes), stats };
}

async function assertAclAndMountBoundary(probe: PolicyProbe, fixedPath: string): Promise<void> {
  const run = probe.runCommand;
  if (!run) {
    refuse('Unable to verify ACL/mount boundary for external policy', 'TRUST_ANCHOR_MISMATCH');
  }
  let aclOutput: string;
  let mountOutput: string;
  try {
    if (probe.platform === 'darwin') {
      const acl = await run('ls', ['-lde', '-d', fixedPath]);
      if (acl.exitCode !== 0) {
        refuse('Unable to verify macOS ACLs on external policy', 'TRUST_ANCHOR_MISMATCH');
      }
      aclOutput = acl.stdout;
      const mount = await run('mount', []);
      mountOutput = mount.exitCode === 0 ? mount.stdout : '';
      if (/^\s*\d+:\s/m.test(aclOutput)) {
        refuse('External policy has ACL entries that cannot be trusted', 'TRUST_ANCHOR_MISMATCH');
      }
      const rootMount = mountOutput.split('\n').find((line) => /\son\s\/\s/.test(line));
      if (!rootMount || !/\(.*local.*\)/.test(rootMount)) {
        refuse('Unable to verify local root mount boundary', 'TRUST_ANCHOR_MISMATCH');
      }
    } else {
      const acl = await run('getfacl', ['-c', '-p', fixedPath]);
      if (acl.exitCode !== 0) {
        refuse('Unable to verify Linux ACLs on external policy', 'TRUST_ANCHOR_MISMATCH');
      }
      aclOutput = acl.stdout;
      const mount = await run('stat', ['-f', '-c', '%T', fixedPath]);
      mountOutput = mount.exitCode === 0 ? mount.stdout.trim() : '';
      if (/^(user|group):[^:]+:/m.test(aclOutput)) {
        refuse('External policy has named ACL entries that cannot be trusted', 'TRUST_ANCHOR_MISMATCH');
      }
      if (!['ext4', 'ext3', 'xfs', 'btrfs', 'zfs'].includes(mountOutput)) {
        refuse(`Unsupported filesystem for external policy: ${mountOutput}`, 'TRUST_ANCHOR_MISMATCH');
      }
    }
  } catch (err) {
    if (err instanceof UiProtocolError) {
      throw err;
    }
    refuse('Unable to verify ACL/mount boundary for external policy', 'TRUST_ANCHOR_MISMATCH');
  }
}

export function parseExternalPolicy(
  bytes: Buffer,
  worktreeKey: string,
): { policy: ExternalPolicy; digest: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    refuse('External policy is not valid JSON', 'TRUST_ANCHOR_MISMATCH', {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  const parsed = ExternalPolicySchema.safeParse(raw);
  if (!parsed.success) {
    refuse('External policy schema is invalid', 'TRUST_ANCHOR_MISMATCH', {
      issues: parsed.error.issues,
    });
  }
  const entry = parsed.data.worktrees[worktreeKey];
  if (!entry) {
    refuse(`External policy has no entry for worktreeKey ${worktreeKey}`, 'TRUST_ANCHOR_MISMATCH', {
      worktreeKey,
    });
  }
  if (entry.baseRef.includes('..') || entry.baseRef.includes('@{') || !BASE_REF_PATTERN.test(entry.baseRef)) {
    refuse(`External policy baseRef is unsafe: ${entry.baseRef}`, 'TRUST_ANCHOR_MISMATCH');
  }
  return { policy: parsed.data, digest: sha256Hex(bytes) };
}

export async function verifyFixedExternalPolicy(
  worktreeKey: string,
  probe: PolicyProbe = createDefaultPolicyProbe(),
): Promise<VerifiedExternalPolicy | null> {
  const expectedEtc = probe.platform === 'darwin' ? '/private/etc' : '/etc';
  const fixedPath = fixedPathForPlatform(probe.platform, probe.etcCanonical);
  await assertCanonicEtc(probe.etcPath, expectedEtc);
  await assertTrustedExecutionEnvironment(probe);
  const chain = await readPolicyChain(probe, fixedPath);
  if (chain === null) {
    return null;
  }
  await assertAclAndMountBoundary(probe, fixedPath);
  const { policy, digest } = parseExternalPolicy(chain.bytes, worktreeKey);
  return { policy, digest, path: fixedPath };
}

export function createDefaultPolicyProbe(): PolicyProbe {
  const platform = process.platform;
  const etcCanonical = platform === 'darwin' ? '/private/etc' : '/etc';
  return {
    platform,
    euid: typeof process.geteuid === 'function' ? process.geteuid() : undefined,
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    execPath: process.execPath,
    fixedPath: platform === 'darwin'
      ? '/private/etc/copilot-deliver/trust.json'
      : '/etc/copilot-deliver/trust.json',
    etcPath: '/etc',
    etcCanonical,
    lstat: (target) => lstat(target),
    readFileNoFollow: async (target) => {
      const handle = await open(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw new Error('policy target is not a regular file');
        }
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },
    readTextFile: (target) => readFile(target, 'utf8'),
    access: async (target) => {
      try {
        await access(target);
        return true;
      } catch {
        return false;
      }
    },
    runCommand: async (command, args) => {
      try {
        const result = await execFileAsync(command, args, { encoding: 'utf8' });
        return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (err) {
        const failure = err as NodeJS.ErrnoException & { code?: number | string; stdout?: string; stderr?: string };
        return {
          exitCode: typeof failure.code === 'number' ? failure.code : 1,
          stdout: failure.stdout ?? '',
          stderr: failure.stderr ?? String(err),
        };
      }
    },
  };
}
