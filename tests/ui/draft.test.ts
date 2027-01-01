import { createHash } from 'node:crypto';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DraftError,
  loadDraft,
  runDraft,
  type DraftContext,
  type DraftEnvelope,
  type DraftInvocation,
} from '../../src/ui/draft.js';
import {
  GRILL_SPEC_SKILL_PATH,
  buildGrillSpecSkill,
} from '../../src/init/skills/grill-spec.js';

const NOW = new Date('2027-01-01T12:00:00Z');
const SCOPE = 's-3f2a9c1d8e7b6a50';
const TARGET = 'docs/specs/order-export.md';
const VALID_SPEC = `# Order Export

## Summary

Export the currently filtered order list as CSV.

## Acceptance Criteria

- **AC-1**: Users export the current filtered order list as CSV.
- **AC-2** [logic] [sources: src/orders/export.ts]: CSV escaping handles commas, quotes, and newlines.

## Frozen Contract

- \`GET /api/orders\` returns \`{ items: Order[] }\`.

## Out of Scope

- Scheduled exports.
`;

const tempDirs: string[] = [];

async function createWorkspace(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-draft-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

function makeContext(worktreeRoot: string, overrides: Partial<DraftContext> = {}): DraftContext {
  return {
    worktreeRoot,
    stateDir: '.copilot-deliver/state',
    scope: SCOPE,
    now: NOW,
    ...overrides,
  };
}

function createInvocation(
  body: string | Uint8Array,
  overrides: Partial<DraftInvocation> = {},
): DraftInvocation {
  return {
    action: 'create',
    target: TARGET,
    input: '-',
    stdin: body,
    ...overrides,
  };
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function expectDraftError(
  promise: Promise<unknown>,
  code: string,
  exitCode?: number,
): Promise<DraftError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DraftError);
    const draftError = error as DraftError;
    expect(draftError.code).toBe(code);
    if (exitCode !== undefined) {
      expect(draftError.exitCode).toBe(exitCode);
    }
    return draftError;
  }
  throw new Error(`Expected DraftError with code ${code}`);
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('ui draft create', () => {
  it('freezes normalized LF bytes from stdin, saves only an ignored draft, and returns the draft-only envelope', async () => {
    const root = await createWorkspace();
    const crlfBody = `${VALID_SPEC.replace(/\n/g, '\r\n')}用户订单 📦`;
    const envelope = await runDraft(
      makeContext(root),
      createInvocation(crlfBody, {
        stdin: Readable.from([
          Buffer.from(crlfBody.slice(0, 40), 'utf8'),
          Buffer.from(crlfBody.slice(40), 'utf8'),
        ]),
      }),
    );

    const expectedFullText = `${crlfBody.replace(/\r\n?/g, '\n')}\n`;
    expect(envelope.protocolVersion).toBe('ui-v1');
    expect(envelope.runId).toBeNull();
    expect(envelope.rev).toBe(0);
    expect(envelope.scope).toBe(SCOPE);
    expect(envelope.phase).toBe('awaiting_approval');
    expect(envelope.nextAction).toBeNull();
    expect(envelope.opId).toMatch(/^op-draft-[a-z0-9-]+$/);
    expect(envelope.reasonCode).toBe('APPROVAL_SOURCE_UNVERIFIED');
    expect(envelope.facts.action).toBe('create');
    expect(envelope.facts.targetPath).toBe(TARGET);
    expect(envelope.facts.challenge).toMatch(/^[A-Z0-9]{4}$/);
    expect(envelope.facts.challengeExpiresAt).toBe('2027-01-01T12:15:00Z');
    expect(envelope.facts.specSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(envelope.facts.specSha256).toBe(sha256(expectedFullText));
    expect(envelope.artifacts.fullText).toBe(expectedFullText);
    expect(envelope.artifacts.draftPath).toBe(
      `.copilot-deliver/state/ui-v1/drafts/${envelope.facts.draftId}/spec.md`,
    );
    expect(envelope.choices).toEqual([
      {
        id: 'c1',
        label: `approve spec ${envelope.facts.challenge} (only via trusted channel if enabled)`,
      },
    ]);
    expect(envelope.trust).toEqual({
      approvalSource: 'none',
      provenance: 'unverified_draft',
      writeMode: 'draft_only',
      independentPassEnabled: false,
    });
    expect(envelope.result).toEqual({ kind: 'awaiting_approval', success: false });
    expect(envelope.userMessage).toContain('Not written to docs/specs');

    const storedSpec = await readFile(
      path.join(root, '.copilot-deliver', 'state', 'ui-v1', 'drafts', envelope.facts.draftId, 'spec.md'),
    );
    expect(storedSpec.toString('utf8')).toBe(expectedFullText);
    expect(envelope.artifacts.fullText).toBe(storedSpec.toString('utf8'));

    const recordRaw = await readFile(
      path.join(root, '.copilot-deliver', 'state', 'ui-v1', 'drafts', envelope.facts.draftId, 'draft.json'),
      'utf8',
    );
    const record = JSON.parse(recordRaw) as Record<string, unknown>;
    expect(record.version).toBe(1);
    expect(record.targetPath).toBe(TARGET);
    expect(record.specSha256).toBe(envelope.facts.specSha256);
    expect(record.challenge).toBe(envelope.facts.challenge);
    expect(recordRaw).not.toContain(root);

    expect(await exists(path.join(root, 'docs', 'specs'))).toBe(false);
  });

  it('rejects an existing create target and never modifies docs/specs', async () => {
    const root = await createWorkspace();
    const existing = path.join(root, 'docs', 'specs', 'order-export.md');
    await mkdir(path.dirname(existing), { recursive: true });
    await writeFile(existing, '# Existing\n', 'utf8');

    await expectDraftError(
      runDraft(makeContext(root), createInvocation(VALID_SPEC)),
      'DRAFT_TARGET_EXISTS',
      2,
    );
    expect(await readFile(existing, 'utf8')).toBe('# Existing\n');
    expect(await exists(path.join(root, '.copilot-deliver', 'state', 'ui-v1', 'drafts'))).toBe(false);
  });

  it('rejects body passed through argv/input instead of stdin', async () => {
    const root = await createWorkspace();
    await expectDraftError(
      runDraft(makeContext(root), createInvocation('', { input: VALID_SPEC, stdin: undefined })),
      'POLICY_FORBIDDEN_ARGV_BODY',
      2,
    );
    await expectDraftError(
      runDraft(
        makeContext(root),
        createInvocation(VALID_SPEC, {
          body: VALID_SPEC,
        } as unknown as Partial<DraftInvocation>),
      ),
      'POLICY_FORBIDDEN_ARGV_BODY',
      2,
    );
    await expectDraftError(
      runDraft(makeContext(root), createInvocation('', { input: undefined, stdin: undefined })),
      'POLICY_FORBIDDEN_ARGV_BODY',
      2,
    );
    expect(await exists(path.join(root, '.copilot-deliver'))).toBe(false);
  });

  it('rejects approval-like fields and never claims approval', async () => {
    const root = await createWorkspace();
    await expectDraftError(
      runDraft(
        makeContext(root),
        createInvocation(VALID_SPEC, {
          approved: true,
        } as unknown as Partial<DraftInvocation>),
      ),
      'POLICY_FORBIDDEN_FIELD',
      2,
    );
    await expectDraftError(
      runDraft(
        makeContext(root),
        createInvocation(VALID_SPEC, {
          writeMode: 'write',
        } as unknown as Partial<DraftInvocation>),
      ),
      'POLICY_FORBIDDEN_FIELD',
      2,
    );
  });

  it('rejects invalid create targets and path escapes', async () => {
    const root = await createWorkspace();
    const badTargets = [
      'docs/specs/nested/order.md',
      '/tmp/docs/specs/order.md',
      'docs/specs/../order.md',
      '../order.md',
      'docs/specs/order.txt',
      'docs/specs/order export.md',
      'docs/specs/订单.md',
      'docs/specs/Order.md',
      'docs\\specs\\order.md',
    ];
    for (const target of badTargets) {
      await expectDraftError(
        runDraft(makeContext(root), createInvocation(VALID_SPEC, { target })),
        'POLICY_INVALID_TARGET',
        2,
      );
    }
    expect(await exists(path.join(root, '.copilot-deliver'))).toBe(false);
  });

  it('rejects template errors and invalid UTF-8 without writing a draft', async () => {
    const root = await createWorkspace();
    await expectDraftError(
      runDraft(makeContext(root), createInvocation('# Title\n\n- AC-1: Only one\n')),
      'SPEC_VALIDATION_FAILED',
      1,
    );
    await expectDraftError(
      runDraft(makeContext(root), createInvocation(new Uint8Array([0xff, 0xfe, 0xfd]))),
      'SPEC_VALIDATION_FAILED',
      1,
    );
    expect(await exists(path.join(root, '.copilot-deliver', 'state', 'ui-v1', 'drafts'))).toBe(false);
  });

  it('rejects unsafe state directories and invalid scopes', async () => {
    const root = await createWorkspace();
    const outside = await createWorkspace();
    await expectDraftError(
      runDraft(makeContext(root, { stateDir: '../outside-state' }), createInvocation(VALID_SPEC)),
      'POLICY_UNSAFE_PATH',
      2,
    );
    await symlink(outside, path.join(root, 'linked-state'));
    await expectDraftError(
      runDraft(makeContext(root, { stateDir: 'linked-state' }), createInvocation(VALID_SPEC)),
      'POLICY_UNSAFE_PATH',
      2,
    );
    await expectDraftError(
      runDraft(makeContext(root, { stateDir: 'docs/specs/state' }), createInvocation(VALID_SPEC)),
      'POLICY_UNSAFE_PATH',
      2,
    );
    await expectDraftError(
      runDraft(makeContext(root, { scope: '../escape' }), createInvocation(VALID_SPEC)),
      'POLICY_INVALID_SCOPE',
      2,
    );
  });
});

describe('ui draft adopt', () => {
  it('copies exact existing bytes without LF reflow and returns a draft-only envelope', async () => {
    const root = await createWorkspace();
    const existing = path.join(root, 'docs', 'specs', 'order-export.md');
    await mkdir(path.dirname(existing), { recursive: true });
    const exactText = VALID_SPEC.replace(/\n/g, '\r\n').replace('Order Export', '订单导出 📦');
    const exactBytes = Buffer.from(exactText, 'utf8');
    await writeFile(existing, exactBytes);

    const envelope = await runDraft(makeContext(root), {
      action: 'adopt',
      target: TARGET,
      stdin: {
        [Symbol.asyncIterator]: () => {
          throw new Error('adopt must not read stdin');
        },
      },
    });

    expect(envelope.phase).toBe('awaiting_approval');
    expect(envelope.facts.action).toBe('adopt');
    expect(envelope.facts.targetPath).toBe(TARGET);
    expect(envelope.facts.specSha256).toBe(sha256(exactBytes));
    expect(envelope.artifacts.fullText).toBe(exactText);
    expect(envelope.trust.writeMode).toBe('draft_only');
    expect(envelope.result).toEqual({ kind: 'awaiting_approval', success: false });
    expect(envelope.userMessage).toContain('Not written to docs/specs');

    const stored = await readFile(
      path.join(root, '.copilot-deliver', 'state', 'ui-v1', 'drafts', envelope.facts.draftId, 'spec.md'),
    );
    expect(stored.equals(exactBytes)).toBe(true);
    expect((await readFile(existing)).equals(exactBytes)).toBe(true);
  });

  it('rejects missing, escaping, or symlinked adopt targets', async () => {
    const root = await createWorkspace();
    const outside = await createWorkspace();
    const outsideFile = path.join(outside, 'outside.md');
    await writeFile(outsideFile, VALID_SPEC, 'utf8');

    await expectDraftError(
      runDraft(makeContext(root), { action: 'adopt', target: TARGET }),
      'DRAFT_TARGET_NOT_FOUND',
      1,
    );
    await expectDraftError(
      runDraft(makeContext(root), { action: 'adopt', target: '../outside.md' }),
      'POLICY_INVALID_TARGET',
      2,
    );
    await expectDraftError(
      runDraft(makeContext(root), { action: 'adopt', target: '/abs/spec.md' }),
      'POLICY_INVALID_TARGET',
      2,
    );

    await mkdir(path.join(root, 'docs', 'specs'), { recursive: true });
    await symlink(outsideFile, path.join(root, 'docs', 'specs', 'linked.md'));
    await expectDraftError(
      runDraft(makeContext(root), { action: 'adopt', target: 'docs/specs/linked.md' }),
      'POLICY_UNSAFE_PATH',
      2,
    );
    expect(await exists(path.join(root, '.copilot-deliver'))).toBe(false);
  });

  it('rejects an invalid adopt candidate without creating a draft', async () => {
    const root = await createWorkspace();
    const existing = path.join(root, 'docs', 'specs', 'bad.md');
    await mkdir(path.dirname(existing), { recursive: true });
    await writeFile(existing, '# Bad\n\n- AC-1: Missing contract and scope.\n', 'utf8');

    await expectDraftError(
      runDraft(makeContext(root), { action: 'adopt', target: 'docs/specs/bad.md' }),
      'SPEC_VALIDATION_FAILED',
      1,
    );
    expect(await exists(path.join(root, '.copilot-deliver', 'state', 'ui-v1', 'drafts'))).toBe(false);
  });
});

describe('draft persistence validity', () => {
  async function createSavedDraft(root: string): Promise<DraftEnvelope> {
    return runDraft(makeContext(root), createInvocation(VALID_SPEC));
  }

  it('loads a fresh draft and invalidates it on expiry or edit', async () => {
    const root = await createWorkspace();
    const envelope = await createSavedDraft(root);
    const draftId = envelope.facts.draftId;

    const fresh = await loadDraft(makeContext(root), draftId);
    expect(fresh.valid).toBe(true);
    if (fresh.valid) {
      expect(fresh.draft.record.draftId).toBe(draftId);
      expect(fresh.draft.record.challenge).toBe(envelope.facts.challenge);
      expect(fresh.draft.fullText).toBe(envelope.artifacts.fullText);
      expect(fresh.draft.draftPath).toBe(envelope.artifacts.draftPath);
    }

    const justBefore = await loadDraft(
      makeContext(root, { now: new Date('2027-01-01T12:14:59Z') }),
      draftId,
    );
    expect(justBefore.valid).toBe(true);
    const expired = await loadDraft(
      makeContext(root, { now: new Date('2027-01-01T12:15:00Z') }),
      draftId,
    );
    expect(expired.valid).toBe(false);
    if (!expired.valid) {
      expect(expired.reason).toBe('DRAFT_EXPIRED');
    }

    const specPath = path.join(
      root,
      '.copilot-deliver',
      'state',
      'ui-v1',
      'drafts',
      draftId,
      'spec.md',
    );
    await writeFile(specPath, `${envelope.artifacts.fullText}\nEdited.\n`, 'utf8');
    const edited = await loadDraft(makeContext(root), draftId);
    expect(edited.valid).toBe(false);
    if (!edited.valid) {
      expect(edited.reason).toBe('DRAFT_EDITED');
    }
  });

  it('rejects missing drafts, invalid draft ids, unknown versions, and corrupt records', async () => {
    const root = await createWorkspace();
    const missing = await loadDraft(makeContext(root), 'draft-does-not-exist');
    expect(missing.valid).toBe(false);
    if (!missing.valid) {
      expect(missing.reason).toBe('DRAFT_NOT_FOUND');
    }
    const traversal = await loadDraft(makeContext(root), '../escape');
    expect(traversal.valid).toBe(false);
    if (!traversal.valid) {
      expect(traversal.reason).toBe('DRAFT_INVALID_ID');
    }

    const envelope = await createSavedDraft(root);
    const draftDir = path.join(
      root,
      '.copilot-deliver',
      'state',
      'ui-v1',
      'drafts',
      envelope.facts.draftId,
    );
    const recordPath = path.join(draftDir, 'draft.json');
    const original = await readFile(recordPath, 'utf8');
    const parsed = JSON.parse(original) as Record<string, unknown>;
    await writeFile(recordPath, `${JSON.stringify({ ...parsed, version: 99 }, null, 2)}\n`, 'utf8');
    const unknownVersion = await loadDraft(makeContext(root), envelope.facts.draftId);
    expect(unknownVersion.valid).toBe(false);
    if (!unknownVersion.valid) {
      expect(unknownVersion.reason).toBe('DRAFT_UNSUPPORTED_VERSION');
    }

    await writeFile(recordPath, '{not valid json', 'utf8');
    const corrupt = await loadDraft(makeContext(root), envelope.facts.draftId);
    expect(corrupt.valid).toBe(false);
    if (!corrupt.valid) {
      expect(corrupt.reason).toBe('DRAFT_CORRUPT');
    }

    expect((await lstat(draftDir)).isDirectory()).toBe(true);
    expect(await readdir(path.dirname(draftDir))).toContain(envelope.facts.draftId);
  });
});

describe('grill-spec skill asset', () => {
  const skill = buildGrillSpecSkill();
  const content = skill.content;

  it('exports an optional, non-auto-invoked skill asset without a model claim', () => {
    expect(skill.path).toBe(GRILL_SPEC_SKILL_PATH);
    expect(skill.path).toBe('.github/skills/grill-spec/SKILL.md');
    expect(content.startsWith('---\n')).toBe(true);
    expect(content).toMatch(/^name:\s+grill-spec$/m);
    expect(content).toMatch(/^description:\s+.+$/m);
    expect(content).toMatch(/^disable-model-invocation:\s+true$/m);
    expect(content).not.toMatch(/^model:\s*/m);
    expect(content).not.toMatch(/under docs\/specs/i);
    expect(content).not.toMatch(/Ask one focused round/i);
  });

  it('investigates repository facts first and interviews in dependency-ordered frontier rounds', () => {
    expect(content).toContain('design tree');
    expect(content).toContain('frontier');
    expect(content).toContain('_template.md');
    expect(content).toContain('existing specs');
    expect(content).toContain('docs/feature-map.md');
    expect(content).toContain('schemas/openapi.yaml');
    expect(content).toContain('source code');
    expect(content).toContain('tests');
    expect(content).toContain('contract');
    expect(content).toContain('Facts are your job');
    expect(content).toContain('Q1');
    expect(content).toContain('Recommended answer');
    expect(content).toMatch(/wait for the user'?s answers?/i);
    expect(content).toMatch(/recompute/i);
    expect(content).toMatch(/later round/i);
    expect(content).toMatch(/never ask the user (?:for|to provide) (?:a )?spec path|do not ask the user (?:for|to provide)/i);
    expect(content).toMatch(/terminal commands/i);
  });

  it('separately confirms understanding, displays full text, path, and hash, and treats confirmation as content-only', () => {
    expect(content).toMatch(/explicit(?:ly)? confirm(?:ation)? of (?:shared )?understanding/i);
    expect(content).toMatch(/frontier is empty/i);
    expect(content).toMatch(/complete, template-shaped draft/i);
    expect(content).toMatch(/full text/i);
    expect(content).toMatch(/target (?:relative )?path/i);
    expect(content).toMatch(/SHA-256/);
    expect(content).toMatch(/explicit user confirmation/i);
    expect(content).toMatch(/content confirmation only/i);
    expect(content).toMatch(/P0/);
    expect(content).toMatch(/cannot grant (?:write )?authority|does not grant/i);
    expect(content).toMatch(/pending governance registration/i);
    expect(content).toMatch(/registered existing spec/i);
    expect(content).toContain('/deliver');
    expect(content).toMatch(/Stage 0[^.\n]*(?:never skipped|not skipped)/i);
    expect(content).toMatch(/never (?:approve|writes?|write)|NEVER (?:approve|write)/i);
    expect(content).toContain('Not written to docs/specs');
  });

  it('uses a safe ignored single-use input file for stdin redirection and falls back to display-only', () => {
    expect(content).toContain('.copilot-deliver/ui-input/');
    expect(content).toMatch(/<random[^>]*>\.md/);
    expect(content).toMatch(/ignored/i);
    expect(content).toMatch(/symlink|symbolic link/i);
    expect(content).toMatch(/exclusive|does not already exist|already exists/i);
    expect(content).toMatch(/single command/i);
    expect(content).toMatch(/stdin redirect|<\s*\.copilot-deliver\/ui-input/i);
    expect(content).toMatch(/clean ?up only (?:this|the) (?:single-use )?temp(?:orary)? file|remove only (?:this|the) (?:single-use )?temp(?:orary)? file/i);
    expect(content).toMatch(/never (?:put|pass|concatenate|include)[^.\n]*(?:argv|command|log)/i);
    expect(content).toMatch(/if (?:you )?(?:cannot|can'?t|lack)[^.\n]*(?:safe|capabilit)[^.\n]*(?:display|show) (?:only )?the draft/i);
    expect(content).toContain('ui draft');
    expect(content).toContain('--input -');
    expect(content).toContain('--action adopt');
    expect(content).toContain('docs/specs');
  });
});
