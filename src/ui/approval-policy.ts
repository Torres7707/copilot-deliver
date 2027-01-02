import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, open, readFile, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { assertAclAndMountBoundary, policyRefuse } from './approval-policy-env.js';
import { UiProtocolError } from './protocol.js';

const execFileAsync = promisify(execFile);
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const BASE_REF_PATTERN = /^refs\/(remotes|heads)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const DARWIN_FIXED_PATH = '/private/etc/copilot-deliver/trust.json';
const LINUX_FIXED_PATH = '/etc/copilot-deliver/trust.json';
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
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
  containerDetected?: boolean;
  capabilities?: string;
  // Linux privilege isolation evidence (all required for non-root with policy):
  // - linuxUid: uid field from /proc/self/status (proof of UID at read time)
  // - linuxNoNewPrivs: NoNewPrivs=1 (prevents exec-based elevation)
  // - linuxCapEff: effective capabilities bitmask (must be 0x0)
  // - linuxCapPrm: permitted capabilities bitmask (must be 0x0)
  // - linuxCapInh: inheritable capabilities bitmask (must be 0x0)
  linuxUid?: string;
  linuxNoNewPrivs?: string; // "1" if set
  linuxCapEff?: string; // "0" if empty
  linuxCapPrm?: string; // "0" if empty
  linuxCapInh?: string; // "0" if empty
  linuxCapAmb?: string; // "0" if empty
  lstat(target: string): Promise<StatLike>;
  readFileNoFollow(target: string): Promise<Buffer>;
  readTextFile?(target: string): Promise<string>;
  access?(target: string): Promise<boolean>;
  canonicalize?(target: string): Promise<string>;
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

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function fixedPathForPlatform(platform: string): string {
  if (platform === 'darwin') {
    return DARWIN_FIXED_PATH;
  }
  if (platform === 'linux') {
    return LINUX_FIXED_PATH;
  }
  policyRefuse(`Unsupported platform for external policy verification: ${platform}`, { platform });
}

function assertRootOwnedAndSafeMode(stat: StatLike, target: string, isFinal: boolean): void {
  if (stat.isSymbolicLink()) {
    policyRefuse(`External policy path contains a symbolic link: ${target}`, { target });
  }
  if (stat.uid !== 0) {
    policyRefuse(`External policy component is not root-owned: ${target}`, { target, uid: stat.uid });
  }
  // Group/other write bits must be clear; root-owner write is allowed (0755 dirs / 0644 files).
  if ((stat.mode & 0o022) !== 0) {
    policyRefuse(`External policy component is group/world writable: ${target}`, {
      target,
      mode: stat.mode,
    });
  }
  if (isFinal) {
    if (!stat.isFile() || stat.nlink !== 1) {
      policyRefuse(`External policy target must be a single-link regular file: ${target}`, {
        target,
        nlink: stat.nlink,
      });
    }
  } else if (!stat.isDirectory()) {
    policyRefuse(`External policy ancestor is not a directory: ${target}`, { target });
  }
}

async function assertCanonicalEtc(probe: PolicyProbe, expected: string): Promise<void> {
  let canonical: string;
  try {
    canonical = probe.canonicalize ? await probe.canonicalize('/etc') : await realpath('/etc');
  } catch {
    policyRefuse('Unable to canonicalize /etc for external policy verification');
  }
  if (canonical !== expected) {
    policyRefuse(`Unexpected /etc canonical alias: ${canonical}`, {
      etcPath: '/etc',
      canonical,
      expected,
    });
  }
}

async function assertTrustedExecutionEnvironment(probe: PolicyProbe): Promise<void> {
  if (probe.platform !== 'darwin' && probe.platform !== 'linux') {
    policyRefuse(`Unsupported execution platform: ${probe.platform}`, {
      platform: probe.platform,
    });
  }
  if (probe.euid === undefined || probe.uid === undefined || probe.euid === 0 || probe.uid === 0) {
    policyRefuse('External policy requires a non-root effective agent', {
      euid: probe.euid,
      uid: probe.uid,
    });
  }
  // Non-root process: validate real privilege isolation evidence per §5.2.
  if (probe.euid !== 0 && probe.uid !== 0) {
    if (probe.platform === 'linux') {
      // On Linux, non-root is acceptable only with provable isolation: NoNewPrivs=1 + all-zero hex capabilities.
      const capEffIsZero = probe.linuxCapEff ? /^0+$/.test(probe.linuxCapEff) : false;
      const capPrmIsZero = probe.linuxCapPrm ? /^0+$/.test(probe.linuxCapPrm) : false;
      const capInhIsZero = probe.linuxCapInh ? /^0+$/.test(probe.linuxCapInh) : false;
      const capAmbIsZero = probe.linuxCapAmb ? /^0+$/.test(probe.linuxCapAmb) : false;
      if (
        !probe.linuxUid ||
        probe.linuxUid === '0' ||
        probe.linuxNoNewPrivs !== '1' ||
        !capEffIsZero ||
        !capPrmIsZero ||
        !capInhIsZero ||
        !capAmbIsZero
      ) {
        policyRefuse('Non-root Linux process lacks privilege isolation evidence', {
          linuxUid: probe.linuxUid,
          linuxNoNewPrivs: probe.linuxNoNewPrivs,
          linuxCapEff: probe.linuxCapEff,
          linuxCapPrm: probe.linuxCapPrm,
          linuxCapInh: probe.linuxCapInh,
          linuxCapAmb: probe.linuxCapAmb,
        });
      }
    } else if (probe.platform === 'darwin') {
      // On macOS, cannot verify privilege isolation at runtime; reject non-root conservatively.
      policyRefuse('Non-root macOS process cannot prove absence of privilege elevation paths');
    }
  }
  try {
    const execStat = await probe.lstat(probe.execPath);
    if (!execStat.isFile() || (execStat.mode & 0o6000) !== 0) {
      policyRefuse('Agent executable must not be setuid/setgid', {
        execPath: probe.execPath,
        mode: execStat.mode,
      });
    }
  } catch {
    policyRefuse('Unable to inspect agent executable privilege boundary', {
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
    policyRefuse('Container execution cannot prove an independent admin privilege boundary');
  }

  if (probe.platform === 'linux' && probe.readTextFile) {
    let caps: LinuxProcStatus;
    try {
      caps = parseLinuxProcStatus(await probe.readTextFile('/proc/self/status'));
    } catch {
      policyRefuse('Unable to inspect process capabilities');
    }
    const values = {
      capEff: caps.linuxCapEff,
      capPrm: caps.linuxCapPrm,
      capInh: caps.linuxCapInh,
      capAmb: caps.linuxCapAmb,
    };
    if (!Object.values(values).every((cap) => cap !== undefined && /^0+$/.test(cap))) {
      policyRefuse('Process capabilities cannot prove an independent privilege boundary', values);
    }
  }
}

interface PolicyChain {
  bytes: Buffer;
  digest: string;
  paths: string[];
  stats: StatLike[];
}

/**
 * Confirms absence (ENOENT on a component) before any trust requirement applies,
 * so State C (confirmed absent) is distinct from State B (present but untrusted).
 * Symlinks in path hierarchy → State B (immediately rejected, not ENOENT-dependent).
 */
async function readPolicyChain(probe: PolicyProbe, fixedPath: string): Promise<PolicyChain | null> {
  const segments = fixedPath.split('/').filter((segment) => segment.length > 0);
  const paths: string[] = ['/'];
  let current = '';
  for (const segment of segments) {
    current = `${current}/${segment}`;
    paths.push(current);
  }
  const found: StatLike[] = [];
  for (let index = 0; index < paths.length; index += 1) {
    const target = paths[index] ?? '';
    let info: StatLike;
    try {
      info = await probe.lstat(target);
    } catch (err) {
      if (isEnoent(err)) {
        // Path component doesn't exist → State C (confirmed absent).
        return null;
      }
      policyRefuse(`Unable to inspect external policy component: ${target}`, { target });
    }
    // Check for symlinks immediately: any symlink in path hierarchy is State B.
    if (info.isSymbolicLink() && index < paths.length - 1) {
      // Symlink in ancestor path (not the final file) → State B (invalid hierarchy).
      policyRefuse(`External policy path contains symlink ancestor: ${target}`, { target });
    }
    found.push(info);
  }
  for (let index = 0; index < found.length; index += 1) {
    const target = paths[index] ?? '';
    const info = found[index];
    if (!info) {
      policyRefuse(`Unable to inspect external policy component: ${target}`, { target });
    }
    // assertRootOwnedAndSafeMode will reject symlinks, non-root ownership, etc.
    assertRootOwnedAndSafeMode(info, target, index === found.length - 1);
  }
  const finalPath = paths[paths.length - 1] ?? fixedPath;
  let bytes: Buffer;
  try {
    bytes = await probe.readFileNoFollow(finalPath);
  } catch {
    // The file was confirmed present by lstat above; a read failure is State B.
    policyRefuse(`Unable to read external policy file: ${finalPath}`, { finalPath });
  }
  // Re-check every chain component after the read to detect symlink/permission swaps.
  for (let index = 0; index < paths.length; index += 1) {
    const target = paths[index] ?? '';
    let after: StatLike;
    try {
      after = await probe.lstat(target);
    } catch {
      policyRefuse(`External policy component changed during read: ${target}`, { target });
    }
    const before = found[index];
    if (
      !before ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.uid !== before.uid ||
      after.mode !== before.mode ||
      after.nlink !== before.nlink
    ) {
      policyRefuse(`External policy component changed during read: ${target}`, { target });
    }
  }
  return { bytes, digest: sha256Hex(bytes), paths, stats: found };
}

export function parseExternalPolicy(
  bytes: Buffer,
  worktreeKey: string,
): { policy: ExternalPolicy; digest: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    policyRefuse('External policy is not valid JSON', {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  const parsed = ExternalPolicySchema.safeParse(raw);
  if (!parsed.success) {
    policyRefuse('External policy schema is invalid', { issues: parsed.error.issues });
  }
  const entry = parsed.data.worktrees[worktreeKey];
  if (!entry) {
    policyRefuse(`External policy has no entry for worktreeKey ${worktreeKey}`, { worktreeKey });
  }
  if (entry.baseRef.includes('..') || entry.baseRef.includes('@{') || !BASE_REF_PATTERN.test(entry.baseRef)) {
    policyRefuse(`External policy baseRef is unsafe: ${entry.baseRef}`);
  }
  return { policy: parsed.data, digest: sha256Hex(bytes) };
}

export async function verifyFixedExternalPolicy(
  worktreeKey: string,
  probe?: PolicyProbe,
): Promise<VerifiedExternalPolicy | null> {
  if (!probe) {
    probe = await createDefaultPolicyProbe();
  }
  const fixedPath = fixedPathForPlatform(probe.platform);
  // State C: only lstat-confirmed absence returns null; environment trust is not
  // required to confirm that no policy exists (legacy explicit stays available).
  const chain = await readPolicyChain(probe, fixedPath);
  if (chain === null) {
    return null;
  }
  // State B / A: the policy exists; any boundary, ACL, mount, or parse failure refuses all downgrade.
  const expectedEtc = probe.platform === 'darwin' ? '/private/etc' : '/etc';
  await assertCanonicalEtc(probe, expectedEtc);
  await assertTrustedExecutionEnvironment(probe);
  await assertAclAndMountBoundary(probe, chain.paths, fixedPath);
  const { policy, digest } = parseExternalPolicy(chain.bytes, worktreeKey);
  if (!SHA256_PATTERN.test(digest)) {
    policyRefuse('External policy digest is invalid');
  }
  return { policy, digest, path: fixedPath };
}

const LINUX_STATUS_PATTERNS = {
  uid: /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/m,
  noNewPrivs: /^NoNewPrivs:\s+(\d+)\s*$/m,
  capEff: /^CapEff:\s+([0-9a-fA-F]{16})\s*$/m,
  capPrm: /^CapPrm:\s+([0-9a-fA-F]{16})\s*$/m,
  capInh: /^CapInh:\s+([0-9a-fA-F]{16})\s*$/m,
  capAmb: /^CapAmb:\s+([0-9a-fA-F]{16})\s*$/m,
} as const;

export interface LinuxProcStatus {
  linuxUid?: string;
  linuxNoNewPrivs?: string;
  linuxCapEff?: string;
  linuxCapPrm?: string;
  linuxCapInh?: string;
  linuxCapAmb?: string;
}

export function parseLinuxProcStatus(status: string): LinuxProcStatus {
  const uidMatch = LINUX_STATUS_PATTERNS.uid.exec(status);
  let linuxUid: string | undefined;
  if (uidMatch) {
    const uids = [uidMatch[1], uidMatch[2], uidMatch[3], uidMatch[4]].map(Number);
    if (uids.every((uid) => uid > 0)) {
      linuxUid = uidMatch[1];
    }
  }
  const linuxNoNewPrivs = LINUX_STATUS_PATTERNS.noNewPrivs.exec(status)?.[1];
  const linuxCapEff = LINUX_STATUS_PATTERNS.capEff.exec(status)?.[1];
  const linuxCapPrm = LINUX_STATUS_PATTERNS.capPrm.exec(status)?.[1];
  const linuxCapInh = LINUX_STATUS_PATTERNS.capInh.exec(status)?.[1];
  const linuxCapAmb = LINUX_STATUS_PATTERNS.capAmb.exec(status)?.[1];
  return {
    ...(linuxUid !== undefined ? { linuxUid } : {}),
    ...(linuxNoNewPrivs !== undefined ? { linuxNoNewPrivs } : {}),
    ...(linuxCapEff !== undefined ? { linuxCapEff } : {}),
    ...(linuxCapPrm !== undefined ? { linuxCapPrm } : {}),
    ...(linuxCapInh !== undefined ? { linuxCapInh } : {}),
    ...(linuxCapAmb !== undefined ? { linuxCapAmb } : {}),
  };
}

export async function createDefaultPolicyProbe(): Promise<PolicyProbe> {
  const platform = process.platform;
  const probe: PolicyProbe = {
    platform,
    euid: typeof process.geteuid === 'function' ? process.geteuid() : undefined,
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    execPath: process.execPath,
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
    canonicalize: (target) => realpath(target),
    runCommand: async (command, args) => {
      if (!path.isAbsolute(command)) {
        throw new UiProtocolError(`Refusing non-absolute system command: ${command}`, {
          reasonCode: 'TRUST_ANCHOR_MISMATCH',
          exitCode: 2,
        });
      }
      try {
        const result = await execFileAsync(command, args, {
          encoding: 'utf8',
          cwd: '/',
          env: { LC_ALL: 'C', LANG: 'C' },
        });
        return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (err) {
        const failure = err as NodeJS.ErrnoException & { code?: number | string; stdout?: string; stderr?: string };
        const exitCode = typeof failure.code === 'number' ? failure.code : 127;
        return {
          exitCode,
          stdout: failure.stdout ?? '',
          stderr: failure.stderr ?? String(err),
        };
      }
    },
  };

  // Extract Linux privilege isolation evidence.
  if (platform === 'linux' && probe.readTextFile) {
    try {
      Object.assign(probe, parseLinuxProcStatus(await probe.readTextFile('/proc/self/status')));
    } catch {
      // If we can't read /proc/self/status, leave the fields undefined → will be rejected.
    }
  }

  return probe;
}
