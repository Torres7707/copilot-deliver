import { describe, expect, it } from 'vitest';
import {
  verifyFixedExternalPolicy,
  type PolicyProbe,
  type VirtualNode,
} from '../../src/ui/approval-policy.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { sha256 } from './approval-helpers.js';

const WORKTREE_KEY = `w-${'a'.repeat(16)}`;
const BASE_SHA = 'f'.repeat(40);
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

function makeProbe(options: {
  nodes?: Record<string, VirtualNode>;
  platform?: string;
  euid?: number;
  uid?: number;
  container?: boolean;
  capabilities?: string;
  aclOutput?: string;
  mountOutput?: string;
  commandFails?: boolean;
} = {}): PolicyProbe {
  const nodes = options.nodes ?? {
    '/': fakeNode({ kind: 'dir', mode: 0o040755 }),
    '/private': fakeNode({ kind: 'dir', mode: 0o040755 }),
    '/private/etc': fakeNode({ kind: 'dir', mode: 0o040755 }),
    '/private/etc/copilot-deliver': fakeNode({ kind: 'dir', mode: 0o040755 }),
    '/private/etc/copilot-deliver/trust.json': fakeNode(),
    '/usr/local/bin/node': fakeNode({ kind: 'file', mode: 0o100755 }),
  };
  return {
    platform: options.platform ?? 'darwin',
    euid: options.euid ?? 501,
    uid: options.uid ?? 501,
    execPath: '/usr/local/bin/node',
    fixedPath: '/private/etc/copilot-deliver/trust.json',
    etcPath: '/etc',
    etcCanonical: '/private/etc',
    containerDetected: options.container ?? false,
    capabilities: options.capabilities ?? '0',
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
        return `CapEff:\t${options.capabilities ?? '0'}\nCapPrm:\t${options.capabilities ?? '0'}\n`;
      }
      if (target === '/proc/1/cgroup') {
        return options.container ? '0::/docker/abc' : '0::/init.scope\n';
      }
      return '';
    },
    access: async (target) => target === '/.dockerenv' && (options.container ?? false),
    runCommand: async () =>
      options.commandFails
        ? { exitCode: 1, stdout: '', stderr: 'failed' }
        : {
            exitCode: 0,
            stdout:
              `${options.aclOutput ?? ''}\n` +
              `${options.mountOutput ?? '/dev/disk1s1 on / (apfs, local, journaled)\next4\n'}`,
            stderr: '',
          },
  };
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
  it('accepts root-owned 0644 file inside root-owned 0755 directories with clean ACLs', async () => {
    const verified = await verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe());
    expect(verified).not.toBeNull();
    expect(verified?.digest).toBe(sha256(POLICY_BYTES));
    expect(verified?.policy.worktrees[WORKTREE_KEY]?.reviewedCommit).toBe(BASE_SHA);
  });

  it('returns null only when the canonical fixed path is confirmed absent', async () => {
    const nodes: Record<string, VirtualNode> = {
      '/': fakeNode({ kind: 'dir', mode: 0o040755 }),
      '/private': fakeNode({ kind: 'dir', mode: 0o040755 }),
      '/private/etc': fakeNode({ kind: 'dir', mode: 0o040755 }),
      '/usr/local/bin/node': fakeNode({ kind: 'file', mode: 0o100755 }),
    };
    expect(await verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ nodes }))).toBeNull();
  });

  it('rejects group/other write bits using (mode & 0o022) === 0 on every component', async () => {
    const badFile = makeProbe({
      nodes: {
        '/': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private/etc': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private/etc/copilot-deliver': fakeNode({ kind: 'dir', mode: 0o040775 }),
        '/private/etc/copilot-deliver/trust.json': fakeNode(),
      },
    });
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, badFile));

    const writableFile = makeProbe({
      nodes: {
        '/': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private/etc': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private/etc/copilot-deliver': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private/etc/copilot-deliver/trust.json': fakeNode({ mode: 0o100664 }),
      },
    });
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, writableFile));
  });

  it('rejects symlink, non-root ownership, non-regular target, and multi-hardlink', async () => {
    for (const node of [
      fakeNode({ kind: 'symlink', mode: 0o120777 }),
      fakeNode({ uid: 501 }),
      fakeNode({ kind: 'dir', mode: 0o040755 }),
      fakeNode({ nlink: 2 }),
    ]) {
      const probe = makeProbe({
        nodes: {
          '/': fakeNode({ kind: 'dir', mode: 0o040755 }),
          '/private': fakeNode({ kind: 'dir', mode: 0o040755 }),
          '/private/etc': fakeNode({ kind: 'dir', mode: 0o040755 }),
          '/private/etc/copilot-deliver': fakeNode({ kind: 'dir', mode: 0o040755 }),
          '/private/etc/copilot-deliver/trust.json': node,
        },
      });
      await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, probe));
    }
  });

  it('rejects root/elevatable/unsupported/container execution environments', async () => {
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ euid: 0 })));
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ uid: 0 })));
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ platform: 'win32' })));
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ container: true })));
    await expectRefusal(
      verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ platform: 'linux', capabilities: '0000003fffffffff' })),
    );
  });

  it('rejects ACLs present or unverifiable mount/ACL boundary', async () => {
    await expectRefusal(
      verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ aclOutput: ' 0: user:501 allow read,write' })),
    );
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, makeProbe({ commandFails: true })));
  });

  it('rejects malformed JSON, wrong version, and missing worktreeKey entry', async () => {
    const badJson = makeProbe({
      nodes: {
        '/': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private/etc': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private/etc/copilot-deliver': fakeNode({ kind: 'dir', mode: 0o040755 }),
        '/private/etc/copilot-deliver/trust.json': fakeNode({ bytes: Buffer.from('{bad') }),
      },
    });
    await expectRefusal(verifyFixedExternalPolicy(WORKTREE_KEY, badJson));
    await expectRefusal(verifyFixedExternalPolicy('w-0000000000000000', makeProbe()));
  });

  it('uses the real fixed path on this machine and confirms it is absent without modifying it', async () => {
    const result = await verifyFixedExternalPolicy(WORKTREE_KEY);
    // This test machine has no admin-provisioned /private/etc/copilot-deliver/trust.json.
    expect(result).toBeNull();
  });
});
