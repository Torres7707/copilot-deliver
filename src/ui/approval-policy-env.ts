import path from 'node:path';
import { UiProtocolError } from './protocol.js';
import type { CommandOutput, PolicyProbe } from './approval-policy.js';

// Fixed absolute system binaries: PATH (and any workspace-shadowed same-name program)
// is never consulted for ACL or mount inspection.
const DARWIN_LS = '/bin/ls';
const DARWIN_MOUNT = '/sbin/mount';
const LINUX_GETFACL_CANDIDATES = ['/usr/bin/getfacl', '/bin/getfacl'] as const;
const LINUX_STAT_CANDIDATES = ['/usr/bin/stat', '/bin/stat'] as const;
// GNU `stat -f -c %T` reports legacy ext2/ext3 for ext4 on many coreutils versions.
const LINUX_LOCAL_FILESYSTEMS = new Set([
  'ext2',
  'ext3',
  'ext4',
  'ext2/ext3',
  'xfs',
  'btrfs',
  'zfs',
]);
const DARWIN_LOCAL_FILESYSTEMS = new Set(['apfs', 'hfs', 'hfsplus', 'ufs']);

export function policyRefuse(message: string, details?: Record<string, unknown>): never {
  throw new UiProtocolError(message, {
    reasonCode: 'TRUST_ANCHOR_MISMATCH',
    exitCode: 2,
    details,
  });
}

function isMissingBinary(result: CommandOutput): boolean {
  return result.exitCode === 127 || /ENOENT|No such file/i.test(result.stderr);
}

async function runFixed(
  probe: PolicyProbe,
  command: string,
  args: string[],
): Promise<CommandOutput> {
  if (!probe.runCommand) {
    policyRefuse('Unable to verify ACL/mount boundary for external policy');
  }
  if (!path.posix.isAbsolute(command)) {
    policyRefuse(`Fixed system command must be absolute: ${command}`, { command });
  }
  try {
    return await probe.runCommand(command, args);
  } catch {
    policyRefuse('Unable to verify ACL/mount boundary for external policy', { command });
  }
}

async function runFirstAvailable(
  probe: PolicyProbe,
  candidates: readonly string[],
  args: string[],
): Promise<CommandOutput> {
  let last: CommandOutput = { exitCode: 127, stdout: '', stderr: '' };
  for (const candidate of candidates) {
    const result = await runFixed(probe, candidate, args);
    if (!isMissingBinary(result)) {
      return result;
    }
    last = result;
  }
  policyRefuse('Required fixed system ACL/stat utility is unavailable', {
    candidates,
    exitCode: last.exitCode,
  });
}

function normalizeMountPoint(value: string): string {
  const normalized = path.posix.normalize(value);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.replace(/\/+$/, '');
  }
  return normalized;
}

function mountCovers(mountPoint: string, target: string): boolean {
  const normalized = normalizeMountPoint(mountPoint);
  if (normalized === '/') {
    return true;
  }
  return target === normalized || target.startsWith(`${normalized}/`);
}

function unescapeProcMount(value: string): string {
  return value
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}

function findCoveringMounts<T>(
  entries: Map<string, T>,
  fixedPath: string,
): Array<{ mountPoint: string; entry: T }> {
  const covering: Array<{ mountPoint: string; entry: T }> = [];
  for (const [mountPoint, entry] of entries) {
    if (mountCovers(mountPoint, fixedPath)) {
      covering.push({ mountPoint, entry });
    }
  }
  return covering;
}

async function assertDarwinBoundary(
  probe: PolicyProbe,
  componentPaths: readonly string[],
  fixedPath: string,
): Promise<void> {
  for (const component of componentPaths) {
    const acl = await runFixed(probe, DARWIN_LS, ['-lde', '-d', component]);
    if (acl.exitCode !== 0) {
      policyRefuse(`Unable to verify macOS ACLs for ${component}`, {
        component,
        exitCode: acl.exitCode,
      });
    }
    if (/^\s*\d+:\s/m.test(acl.stdout)) {
      policyRefuse(`External policy path has ACL entries: ${component}`, { component });
    }
  }
  const mount = await runFixed(probe, DARWIN_MOUNT, []);
  if (mount.exitCode !== 0) {
    policyRefuse('Unable to inspect macOS mount table', { exitCode: mount.exitCode });
  }
  const byMountPoint = new Map<string, string[]>();
  for (const rawLine of mount.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^.+? on (.+?) \(([^)]*)\)$/.exec(line);
    if (!match) {
      continue;
    }
    const mountPoint = normalizeMountPoint(match[1] ?? '');
    const options = (match[2] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    byMountPoint.set(mountPoint, options);
  }
  const covering = findCoveringMounts(byMountPoint, fixedPath);
  if (covering.length === 0) {
    policyRefuse('Unable to identify the mount covering the external policy');
  }
  for (const { mountPoint, entry } of covering) {
    const fsType = entry[0] ?? '';
    if (!entry.includes('local') || !DARWIN_LOCAL_FILESYSTEMS.has(fsType)) {
      policyRefuse(`Unsupported or non-local mount covering external policy: ${mountPoint}`, {
        mountPoint,
        fsType,
        options: entry,
      });
    }
  }
}

async function assertLinuxBoundary(
  probe: PolicyProbe,
  componentPaths: readonly string[],
  fixedPath: string,
): Promise<void> {
  for (const component of componentPaths) {
    const acl = await runFirstAvailable(probe, LINUX_GETFACL_CANDIDATES, ['-c', '-p', component]);
    if (acl.exitCode !== 0) {
      policyRefuse(`Unable to verify Linux ACLs for ${component}`, {
        component,
        exitCode: acl.exitCode,
      });
    }
    if (/^(user|group):[^:\s][^:\n]*:/m.test(acl.stdout) || /^default:/m.test(acl.stdout)) {
      policyRefuse(`External policy path has untrusted ACL entries: ${component}`, { component });
    }
  }
  if (!probe.readTextFile) {
    policyRefuse('Unable to read Linux mount table for external policy');
  }
  let mountsText: string;
  try {
    mountsText = await probe.readTextFile('/proc/mounts');
  } catch {
    policyRefuse('Unable to read /proc/mounts for external policy verification');
  }
  const byMountPoint = new Map<string, string>();
  for (const rawLine of mountsText.split(/\r?\n/)) {
    const fields = rawLine.trim().split(/\s+/);
    if (fields.length < 4) {
      continue;
    }
    const mountPoint = normalizeMountPoint(unescapeProcMount(fields[1] ?? ''));
    byMountPoint.set(mountPoint, fields[2] ?? '');
  }
  const covering = findCoveringMounts(byMountPoint, fixedPath);
  if (covering.length === 0) {
    policyRefuse('Unable to identify the Linux mount covering the external policy');
  }
  for (const { mountPoint, entry } of covering) {
    if (!LINUX_LOCAL_FILESYSTEMS.has(entry)) {
      policyRefuse(`Unsupported filesystem mount covering external policy: ${mountPoint}`, {
        mountPoint,
        fsType: entry,
      });
    }
  }
  const stat = await runFirstAvailable(probe, LINUX_STAT_CANDIDATES, ['-f', '-c', '%T', fixedPath]);
  if (stat.exitCode !== 0) {
    policyRefuse('Unable to determine filesystem type of external policy', {
      exitCode: stat.exitCode,
    });
  }
  const fsType = stat.stdout.trim();
  if (!LINUX_LOCAL_FILESYSTEMS.has(fsType)) {
    policyRefuse(`Unsupported filesystem for external policy: ${fsType}`, { fsType });
  }
}

export async function assertAclAndMountBoundary(
  probe: PolicyProbe,
  componentPaths: readonly string[],
  fixedPath: string,
): Promise<void> {
  if (probe.platform === 'darwin') {
    await assertDarwinBoundary(probe, componentPaths, fixedPath);
    return;
  }
  if (probe.platform === 'linux') {
    await assertLinuxBoundary(probe, componentPaths, fixedPath);
    return;
  }
  policyRefuse(`Unsupported platform for ACL/mount verification: ${probe.platform}`);
}
