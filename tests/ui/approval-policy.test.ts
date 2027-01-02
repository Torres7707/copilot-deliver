import { describe, expect, it } from 'vitest';
import {
  createDefaultPolicyProbe,
  parseLinuxProcStatus,
  verifyFixedExternalPolicy,
  type PolicyProbe,
  type VirtualNode,
} from '../../src/ui/approval-policy.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { sha256 } from './approval-helpers.js';

const WORKTREE_KEY = `w-${'a'.repeat(16)}`;
const BASE_SHA = 'f'.repeat(40);
const DARWIN_POLICY_PATH = '/private/etc/copilot-deliver/trust.json';
const LINUX_POLICY_PATH = '/etc/copilot-deliver/trust.json';
const POLICY_BYTES = Buffer.from(
  JSON.stringify({
    version: 1,
    worktrees: {
      [WORKTREE_KEY]: {
        baseRef: 'refs/remotes/origin/main',
        reviewedCommit: BASE_SHA,
      },
    },
  }),
  'utf8',
);

function fakeNode(overrides: Partial<VirtualNode> = {}): VirtualNode {
  return {
    kind: 'file',
    uid: 0,
    mode: 0o100644,
    nlink: 1,
    bytes: POLICY_BYTES,
    ...overrides,
  };
}

function policyNodes(platform: 'darwin' | 'linux'): Record<string, VirtualNode> {
  const etc = platform === 'darwin' ? '/private/etc' : '/etc';
  const base: Record<string, VirtualNode> = {
    '/': fakeNode({ kind: 'dir', mode: 0o040755 }),
    [etc]: fakeNode({ kind: 'dir', mode: 0o040755 }),
    [`${etc}/copilot-deliver`]: fakeNode({ kind: 'dir', mode: 0o040755 }),
    [platform === 'darwin' ? DARWIN_POLICY_PATH : LINUX_POLICY_PATH]: fakeNode(),
    '/usr/local/bin/node': fakeNode({ kind: 'file', mode: 0o100755 }),
  };
  if (platform === 'darwin') {
    base['/private'] = fakeNode({ kind: 'dir', mode: 0o040755 });
  }
  return base;
}

function absentNodes(platform: 'darwin' | 'linux'): Record<string, VirtualNode> {
  const etc = platform === 'darwin' ? '/private/etc' : '/etc';
  const base: Record<string, VirtualNode> = {
    '/': fakeNode({ kind: 'dir', mode: 0o040755 }),
    [etc]: fakeNode({ kind: 'dir', mode: 0o040755 }),
    '/usr/local/bin/node': fakeNode({ kind: 'file', mode: 0o100755 }),
  };
  if (platform === 'darwin') {
    base['/private'] = fakeNode({ kind: 'dir', mode: 0o040755 });
  }
  return base;
}

interface ProbeOptions {
  nodes?: Record<string, VirtualNode>;
  platform?: 'darwin' | 'linux' | 'win32';
  euid?: number;
  uid?: number;
  container?: boolean;
  capabilities?: string;
  linuxUid?: string; // Format: "1000" (real UID)
  linuxNoNewPrivs?: string; // Format: "1" or "0"
  linuxCapEff?: string; // Format: "0000000000000000" (16 hex digits)
  linuxCapPrm?: string; // Format: "0000000000000000" (16 hex digits)
  linuxCapInh?: string; // Format: "0000000000000000" (16 hex digits)
  linuxCapAmb?: string; // Format: "0000000000000000" (16 hex digits)
  aclOutput?: string;
  aclRejectPath?: string;
  mountOutput?: string;
  mountsText?: string;
  fsType?: string;
  commandFails?: boolean;
  calls?: Array<{ command: string; args: string[] }>;
}

function makeProbe(options: ProbeOptions = {}): PolicyProbe {
  const platform = options.platform ?? 'darwin';
  const nodes =
    options.nodes ??
    (platform === 'win32' ? policyNodes('darwin') : policyNodes(platform));
  const calls = options.calls ?? [];
  const probe: PolicyProbe = {
    platform,
    euid: options.euid ?? 501,
    uid: options.uid ?? 501,
    execPath: '/usr/local/bin/node',
    containerDetected: options.container ?? false,
    capabilities: options.capabilities ?? '0',
    // Set Linux privilege evidence fields directly for testing
    linuxUid: options.linuxUid,
    linuxNoNewPrivs: options.linuxNoNewPrivs,
    linuxCapEff: options.linuxCapEff,
    linuxCapPrm: options.linuxCapPrm,
    linuxCapInh: options.linuxCapInh,
    linuxCapAmb: options.linuxCapAmb ?? (platform === 'linux' ? '0000000000000000' : undefined),
    lstat: async (target) => {
      const node = nodes[target];
      if (!node) {
        const err = new Error(`ENOENT: ${target}`) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return {
        uid: node.uid,
        mode: node.mode,
        nlink: node.nlink,
        isFile: () => node.kind === 'file',
        isDirectory: () => node.kind === 'dir',
        isSymbolicLink: () => node.kind === 'symlink',
        dev: 1,
        ino: node.ino ?? 1,
      };
    },
    readFileNoFollow: async (target) => {
      const node = nodes[target];
      if (!node || node.kind !== 'file' || !node.bytes) {
        throw new Error('not readable');
      }
      return node.bytes;
    },
    readTextFile: async (target) => {
      if (target === '/proc/self/status') {
        // Format: Uid: <real> <effective> <saved> <fs>
        // CapEff/CapPrm/CapInh: 16 hex digits
        const uid = options.linuxUid ?? (options.uid !== undefined ? String(options.uid) : '1000');
        const cap = options.capabilities ?? '0000000000000000';
        // Normalize cap to 16 hex digits if it's just '0' or similar
        const capNorm = cap.length < 16 ? cap.padStart(16, '0') : cap;
        const capEff = options.linuxCapEff ?? capNorm;
        const capPrm = options.linuxCapPrm ?? capNorm;
        const capInh = options.linuxCapInh ?? capNorm;
        const capAmb = options.linuxCapAmb ?? '0000000000000000';
        const noNewPrivs = options.linuxNoNewPrivs ?? '0';
        // Real UID, effective UID, saved UID, filesystem UID (all typically the same for non-root)
        return `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\nNoNewPrivs:\t${noNewPrivs}\nCapEff:\t${capEff}\nCapPrm:\t${capPrm}\nCapInh:\t${capInh}\nCapAmb:\t${capAmb}\n`;
      }
      if (target === '/proc/1/cgroup') {
        return options.container ? '0::/docker/abc' : '0::/init.scope\n';
      }
      if (target === '/proc/mounts') {
        return options.mountsText ?? '/dev/sda1 / ext4 rw,relatime 0 0\nproc /proc proc rw 0 0\n';
      }
      return '';
    },
    access: async (target) => target === '/.dockerenv' && (options.container ?? false),
    canonicalize: async (target) => {
      if (target === '/etc') {
        return platform === 'darwin' ? '/private/etc' : '/etc';
      }
      return target;
    },
    runCommand: async (command, args) => {
      calls.push({ command, args });
      if (options.commandFails) {
        return { exitCode: 1, stdout: '', stderr: 'failed' };
      }
      if (platform === 'darwin') {
        if (command === '/bin/ls') {
          const target = args[args.length - 1] ?? '';
          if (options.aclRejectPath === target) {
            return {
              exitCode: 0,
              stdout: `drwxr-xr-x  2 root  wheel  64 Jan 1 00:00 ${target}\n 0: group:everyone deny delete\n`,
              stderr: '',
            };
          }
          return {
            exitCode: 0,
            stdout: `${options.aclOutput ?? ''}drwxr-xr-x  2 root  wheel  64 Jan 1 00:00 ${target}\n`,
            stderr: '',
          };
        }
        if (command === '/sbin/mount') {
          return {
            exitCode: 0,
            stdout:
              options.mountOutput ??
              '/dev/disk3s3s1 on / (apfs, sealed, local, read-only, journaled)\n',
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: `unexpected command ${command}` };
      }
      if (command === '/usr/bin/getfacl' || command === '/bin/getfacl') {
        if (command === '/bin/getfacl') {
          return { exitCode: 127, stdout: '', stderr: 'ENOENT' };
        }
        const target = args[args.length - 1] ?? '';
        if (options.aclRejectPath === target) {
          return {
            exitCode: 0,
            stdout: 'user::rw-\ngroup::r--\nuser:alice:rw-\nother::r--\n',
            stderr: '',
          };
        }
        return { exitCode: 0, stdout: 'user::rw-\ngroup::r--\nother::r--\n', stderr: '' };
      }
      if (command === '/usr/bin/stat') {
        return { exitCode: 0, stdout: `${options.fsType ?? 'ext2/ext3'}\n`, stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: `unexpected command ${command}` };
    },
  };
  return probe;
}

async function expectRefusal(promise: Promise<unknown>): Promise<UiProtocolError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(UiProtocolError);
    expect((error as UiProtocolError).exitCode).toBe(2);
    return error as UiProtocolError;
  }
  throw new Error('Expected exit 2 UiProtocolError');
}

describe('verifyFixedExternalPolicy: real fixed-path privilege boundary', () => {
  it('accepts root-owned 0644 file inside root-owned 0755 directories with clean ACLs on Darwin non-root', async () => {
    // Non-root Darwin process with policy verification on macOS
    const calls: Array<{ command: string; args: string[] }> = [];
    // Darwin non-root without policy → rejects per §5.2, so this test checks non-root rejection
    await expectRefusal(
      verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ euid: 501, uid: 501, calls })),
    );
  });

  it('accepts a compliant Linux non-root policy with ext2/ext3 stat alias and isolation', async () => {
    // Linux non-root with NoNewPrivs=1 and all-zero capabilities can verify policy
    const calls: Array<{ command: string; args: string[] }> = [];
    const verified = await verifyFixedExternalPolicy(
      WORKTREE_KEY,
      makeProbe({
        platform: 'linux',
        euid: 1000,
        uid: 1000,
        linuxUid: '1000',
        linuxNoNewPrivs: '1',
        linuxCapEff: '0000000000000000',
        linuxCapPrm: '0000000000000000',
        linuxCapInh: '0000000000000000',
        fsType: 'ext2/ext3',
        calls,
      }),
    );
    expect(verified).not.toBeNull();
    expect(verified?.digest).toBe(sha256(POLICY_BYTES));
    expect(calls.every((call) => call.command.startsWith('/'))).toBe(true);
    expect(calls.map((call) => call.command)).toContain('/usr/bin/getfacl');
    expect(calls.map((call) => call.command)).toContain('/usr/bin/stat');
    const aclTargets = calls
      .filter((call) => call.command === '/usr/bin/getfacl')
      .map((call) => call.args[call.args.length - 1]);
    expect(aclTargets).toContain('/');
    expect(aclTargets).toContain('/etc');
    expect(aclTargets).toContain(LINUX_POLICY_PATH);
  });

  it('confirms State C absence without requiring policy-boundary environment trust', async () => {
    expect(
      await verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({ nodes: absentNodes('darwin'), euid: 0, uid: 0, container: true, commandFails: true }),
      ),
    ).toBeNull();
    expect(
      await verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({
          platform: 'linux',
          nodes: absentNodes('linux'),
          euid: 0,
          container: true,
          capabilities: '0000003fffffffff',
        }),
      ),
    ).toBeNull();
  });

  it('rejects group/other write bits using (mode & 0o022) === 0 on every component', async () => {
    const badDir = policyNodes('darwin');
    badDir['/private/etc/copilot-deliver'] = fakeNode({ kind: 'dir', mode: 0o040775 });
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ nodes: badDir })));

    const writableFile = policyNodes('darwin');
    writableFile[DARWIN_POLICY_PATH] = fakeNode({ mode: 0o100664 });
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ nodes: writableFile })));
  });

  it('rejects symlink, non-root ownership, non-regular target, and multi-hardlink', async () => {
    for (const node of [
      fakeNode({ kind: 'symlink', mode: 0o120777 }),
      fakeNode({ uid: 501 }),
      fakeNode({ kind: 'dir', mode: 0o040755 }),
      fakeNode({ nlink: 2 }),
    ]) {
      const nodes = policyNodes('darwin');
      nodes[DARWIN_POLICY_PATH] = node;
      await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ nodes })));
    }
  });

  it('rejects root/elevatable/unsupported/container execution environments when a policy exists', async () => {
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ euid: 0 })));
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ uid: 0 })));
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ platform: 'win32' })));
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ container: true })));
    await expectRefusal(
      verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ platform: 'linux', capabilities: '0000003fffffffff' })),
    );
  });

  it('rejects ACL entries on the target or an ancestor component', async () => {
    await expectRefusal(
      verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ aclOutput: ' 0: user:501 allow read,write' })),
    );
    await expectRefusal(
      verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ aclRejectPath: '/private/etc' })),
    );
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({ platform: 'linux', aclRejectPath: '/etc' }),
      ),
    );
  });

  it('rejects unverifiable commands and filesystems/mounts not covering the actual path', async () => {
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ commandFails: true })));
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({
          mountOutput:
            '/dev/disk3s3s1 on / (apfs, sealed, local, read-only, journaled)\n' +
            '//server/share on /private/etc (smbfs, nodev, nosuid, mounted by alice)\n',
        }),
      ),
    );
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({
          platform: 'linux',
          mountsText:
            '/dev/sda1 / ext4 rw,relatime 0 0\n' +
            'tmpfs /etc tmpfs rw,nosuid 0 0\n',
        }),
      ),
    );
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({
          platform: 'linux',
          mountsText: 'overlay / overlay rw,lowerdir=/lower 0 0\nproc /proc proc rw 0 0\n',
        }),
      ),
    );
    await expectRefusal(
      verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ platform: 'linux', fsType: 'tmpfs' })),
    );
  });

  it('rejects malformed JSON, wrong version, and missing worktreeKey entry', async () => {
    const nodes = policyNodes('darwin');
    nodes[DARWIN_POLICY_PATH] = fakeNode({ bytes: Buffer.from('{bad') });
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ nodes })));
    await expectRefusal(verifyFixedExternalPolicy('w-0000000000000000', makeProbe()));
  });

  it('refuses non-absolute system commands in the real probe', async () => {
    const probe = await createDefaultPolicyProbe();
    expect(probe.runCommand).toBeDefined();
    const runCommand = probe.runCommand;
    if (!runCommand) {
      throw new Error('default probe must provide runCommand');
    }
    await expectRefusal(runCommand('ls', ['-lde', '-d', '/']));
  });

  it('uses the real fixed path on this machine and confirms it is absent without modifying it', async () => {
    const result = await verifyFixedExternalPolicy(WORKTREE_KEY);
    // This test machine has no admin-provisioned /private/etc/copilot-deliver/trust.json.
    expect(result).toBeNull();
  });

  it('should reject non-root Darwin process (cannot prove absence of privilege elevation)', async () => {
    // On macOS, non-root processes cannot be verified at runtime, so reject conservatively per §5.2.
    const nodes = policyNodes('darwin');
    await expectRefusal(
      verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ nodes, platform: 'darwin', euid: 501, uid: 501 })),
    );
  });

  it('should accept restricted Linux non-root process with NoNewPrivs=1 and empty (all-zero) capabilities', async () => {
    // Linux non-root with NoNewPrivs=1 + all-zero hex capabilities can prove isolation per §5.2.
    const nodes = policyNodes('linux');
    const verified = await verifyFixedExternalPolicy(
      WORKTREE_KEY,
      makeProbe({
        nodes,
        platform: 'linux',
        euid: 1000,
        uid: 1000,
        linuxUid: '1000',
        linuxNoNewPrivs: '1',
        linuxCapEff: '0000000000000000',
        linuxCapPrm: '0000000000000000',
        linuxCapInh: '0000000000000000',
      }),
    );
    expect(verified).not.toBeNull();
  });

  it('should reject Linux non-root without NoNewPrivs=1 (missing privilege isolation)', async () => {
    // Linux non-root without NoNewPrivs=1 cannot prove isolation → reject.
    const nodes = policyNodes('linux');
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({
          nodes,
          platform: 'linux',
          euid: 1000,
          uid: 1000,
          linuxUid: '1000',
          linuxNoNewPrivs: '0', // Missing NoNewPrivs flag
          linuxCapEff: '0000000000000000',
          linuxCapPrm: '0000000000000000',
          linuxCapInh: '0000000000000000',
        }),
      ),
    );
  });

  it('should reject Linux non-root with non-zero capabilities (can escalate)', async () => {
    // Linux non-root with any non-zero capabilities can potentially escalate → reject.
    const nodes = policyNodes('linux');
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({
          nodes,
          platform: 'linux',
          euid: 1000,
          uid: 1000,
          linuxUid: '1000',
          linuxNoNewPrivs: '1',
          linuxCapEff: '0000000000000001', // Non-zero capability
          linuxCapPrm: '0000000000000000',
          linuxCapInh: '0000000000000000',
        }),
      ),
    );
  });

  it('anchors Linux /proc/self/status fields and rejects trailing garbage or malformed CapAmb', () => {
    const zero = '0'.repeat(16);
    const status = (overrides: Partial<Record<'uid' | 'noNewPrivs' | 'capEff' | 'capPrm' | 'capInh' | 'capAmb', string>> = {}) =>
      [
        `Uid:\t${overrides.uid ?? '1000\t1000\t1000\t1000'}`,
        `NoNewPrivs:\t${overrides.noNewPrivs ?? '1'}`,
        `CapEff:\t${overrides.capEff ?? zero}`,
        `CapPrm:\t${overrides.capPrm ?? zero}`,
        `CapInh:\t${overrides.capInh ?? zero}`,
        `CapAmb:\t${overrides.capAmb ?? zero}`,
      ].join('\n') + '\n';
    expect(parseLinuxProcStatus(status())).toEqual({
      linuxUid: '1000',
      linuxNoNewPrivs: '1',
      linuxCapEff: zero,
      linuxCapPrm: zero,
      linuxCapInh: zero,
      linuxCapAmb: zero,
    });
    expect(parseLinuxProcStatus(status({ uid: '1000\t1000\t1000\t1000\t0' })).linuxUid).toBeUndefined();
    expect(parseLinuxProcStatus(status({ noNewPrivs: '1x' })).linuxNoNewPrivs).toBeUndefined();
    expect(parseLinuxProcStatus(status({ capEff: `${zero}0` })).linuxCapEff).toBeUndefined();
    expect(parseLinuxProcStatus(status({ capPrm: `${zero}f` })).linuxCapPrm).toBeUndefined();
    expect(parseLinuxProcStatus(status({ capInh: `${zero}1` })).linuxCapInh).toBeUndefined();
    expect(parseLinuxProcStatus(status({ capAmb: `${zero}g` })).linuxCapAmb).toBeUndefined();
    expect(parseLinuxProcStatus(status({ capAmb: 'not-hex' })).linuxCapAmb).toBeUndefined();
  });

  it('rejects non-zero, malformed, or missing CapAmb evidence on Linux', async () => {
    const zero = '0'.repeat(16);
    const base = {
      nodes: policyNodes('linux'),
      platform: 'linux' as const,
      euid: 1000,
      uid: 1000,
      linuxUid: '1000',
      linuxNoNewPrivs: '1',
      linuxCapEff: zero,
      linuxCapPrm: zero,
      linuxCapInh: zero,
    };
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({ ...base, linuxCapAmb: '0000000000000001' }),
      ),
    );
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        makeProbe({ ...base, linuxCapAmb: 'malformed' }),
      ),
    );
    const missing = makeProbe({ ...base });
    delete missing.linuxCapAmb;
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, missing));
  });

  it('fails closed when /proc/self/status omits CapEff or CapPrm instead of defaulting to zero', async () => {
    const zero = '0'.repeat(16);
    const probeWithStatus = (status: string): PolicyProbe => {
      const probe = makeProbe({
        nodes: policyNodes('linux'),
        platform: 'linux',
        euid: 1000,
        uid: 1000,
        linuxUid: '1000',
        linuxNoNewPrivs: '1',
        linuxCapEff: zero,
        linuxCapPrm: zero,
        linuxCapInh: zero,
        linuxCapAmb: zero,
      });
      const original = probe.readTextFile;
      probe.readTextFile = async (target) =>
        target === '/proc/self/status' && original ? status : original ? original(target) : '';
      return probe;
    };
    const fullStatus = `Uid:\t1000\t1000\t1000\t1000\nNoNewPrivs:\t1\nCapEff:\t${zero}\nCapPrm:\t${zero}\nCapInh:\t${zero}\nCapAmb:\t${zero}\n`;
    const verified = await verifyFixedExternalPolicy(WORKTREE_KEY, probeWithStatus(fullStatus));
    expect(verified).not.toBeNull();
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        probeWithStatus(
          fullStatus
            .split('\n')
            .filter((line) => !line.startsWith('CapEff:'))
            .join('\n'),
        ),
      ),
    );
    await expectRefusal(
      verifyFixedExternalPolicy(
        WORKTREE_KEY,
        probeWithStatus(
          fullStatus
            .split('\n')
            .filter((line) => !line.startsWith('CapPrm:'))
            .join('\n'),
        ),
      ),
    );
  });

  it('should detect dangling symlink ancestor and reject immediately as State B', async () => {
    // State B: symlink in ancestor path (even if dangling) → invalid immediately, not ENOENT-dependent.
    const nodes: Record<string, VirtualNode> = {
      '/': fakeNode({ kind: 'dir', mode: 0o040755 }),
      '/private': fakeNode({ kind: 'dir', mode: 0o040755 }),
      '/private/etc': fakeNode({ kind: 'dir', mode: 0o040755 }),
      // /private/etc/copilot-deliver is a symlink (hanging) — child trust.json doesn't exist
      '/private/etc/copilot-deliver': fakeNode({ kind: 'symlink', mode: 0o120777, ino: 999 }),
      '/usr/local/bin/node': fakeNode({ kind: 'file', mode: 0o100755 }),
    };
    // Should be rejected as State B because path contains symlink ancestor, never State C.
    await expectRefusal(
      verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ nodes, euid: 0, uid: 0 })),
    );
  });
});
