import { access, readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CONFIG_FILENAME,
  type DeliverConfig,
  createDefaultConfig,
  loadConfig,
} from '../core/config.js';
import { recordDiagnosticEvent } from '../core/diagnostics.js';
import { ConfigError } from '../core/errors.js';
import { NodeCommandRunner } from '../core/exec.js';
import { ExecGitClient } from '../core/git.js';
import { GhCliGitHubClient, MockGitHubClient, type GitHubComment } from '../core/github-client.js';
import type { RunResult, RunState, RunStatus, WatchOptions, WatchResult } from './index.js';
import { assertRunnerModelsConfigured, runDelivery } from './pipeline.js';
import { QUESTION_COMMENT_MARKER } from './prompts.js';
import {
  canonicalizeCandidatePath,
  listRunStates,
  parseIssueNumber,
} from './state.js';
import { isUiLockActiveForWorktree } from './ui-lock-skip.js';

const SKIP_STATUSES: ReadonlySet<RunStatus> = new Set([
  'succeeded',
  'blocked',
  'running',
  'awaiting_clarification',
]);

const DEFAULT_SPECS_DIR = 'docs/specs';

export { isUiLockActiveForWorktree };

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

async function loadEffectiveConfig(
  repoRoot: string,
  configPath?: string,
): Promise<DeliverConfig> {
  if (configPath) {
    return loadConfig(repoRoot, configPath);
  }

  const defaultPath = path.resolve(repoRoot, DEFAULT_CONFIG_FILENAME);
  try {
    await access(defaultPath);
  } catch (err) {
    if (isEnoent(err)) {
      return createDefaultConfig();
    }
    throw err;
  }

  return loadConfig(repoRoot);
}

interface ReplyAuthz {
  allowedAnswerAuthors?: readonly string[];
  issueAuthor?: string;
}

function isAuthorizedReplyAuthor(author: string, authz: ReplyAuthz): boolean {
  const normalizedAuthor = author.trim().toLowerCase();
  if (normalizedAuthor.length === 0) {
    return false;
  }
  if (authz.allowedAnswerAuthors && authz.allowedAnswerAuthors.length > 0) {
    return authz.allowedAnswerAuthors.some(
      (allowed) => allowed.trim().toLowerCase() === normalizedAuthor,
    );
  }
  if (authz.issueAuthor && authz.issueAuthor.trim().length > 0) {
    return authz.issueAuthor.trim().toLowerCase() === normalizedAuthor;
  }
  return false;
}

function findLatestHumanReply(
  comments: GitHubComment[],
  state: RunState,
  authz: ReplyAuthz,
): GitHubComment | null {
  let anchorIndex = -1;
  if (state.questionCommentId) {
    anchorIndex = comments.findIndex((comment) => comment.id === state.questionCommentId);
  }
  if (anchorIndex === -1) {
    for (let i = comments.length - 1; i >= 0; i -= 1) {
      const candidate = comments[i];
      if (candidate && candidate.body.includes(QUESTION_COMMENT_MARKER)) {
        anchorIndex = i;
        break;
      }
    }
  }

  const candidates =
    anchorIndex >= 0
      ? comments.slice(anchorIndex + 1)
      : state.questionCommentId
        ? []
        : comments;

  const replies = candidates.filter((comment) => {
    if (state.questionCommentId && comment.id === state.questionCommentId) {
      return false;
    }
    if (comment.author === 'mock-bot') {
      return false;
    }
    if (comment.body.includes(QUESTION_COMMENT_MARKER)) {
      return false;
    }
    if (comment.body.trim().length === 0) {
      return false;
    }
    return isAuthorizedReplyAuthor(comment.author, authz);
  });

  return replies.length > 0 ? (replies[replies.length - 1] ?? null) : null;
}

async function collectBlockedSpecPaths(
  repoRoot: string,
  states: RunState[],
): Promise<Set<string>> {
  const blocked = new Set<string>();
  for (const state of states) {
    if (!SKIP_STATUSES.has(state.status)) {
      continue;
    }
    if (state.specPath) {
      blocked.add(await canonicalizeCandidatePath(repoRoot, state.specPath));
    }
    if (parseIssueNumber(state.input) === null) {
      blocked.add(await canonicalizeCandidatePath(repoRoot, state.input));
    }
  }
  return blocked;
}

async function discoverLocalSpecs(repoRoot: string, specsDir: string): Promise<string[]> {
  const resolvedDir = path.resolve(repoRoot, specsDir);
  let entries;
  try {
    entries = await readdir(resolvedDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) {
      return [];
    }
    throw err;
  }

  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.toLowerCase().endsWith('.md') &&
        entry.name.toLowerCase() !== '_template.md',
    )
    .map((entry) => path.join(resolvedDir, entry.name))
    .sort((a, b) => a.localeCompare(b));
}

export async function runWatch(options: WatchOptions): Promise<WatchResult> {
  const cwd = options.cwd ?? process.cwd();
  const commandRunner = options.commandRunner ?? new NodeCommandRunner();
  const git = options.git ?? new ExecGitClient(commandRunner);
  let repoRoot = path.resolve(cwd);

  try {
    if (!(await git.isGitRepo(cwd))) {
      throw new ConfigError(`Directory is not a git repository: ${cwd}`, { cwd });
    }
    repoRoot = await git.getRepoRoot(cwd);
    const config = await loadEffectiveConfig(repoRoot, options.configPath);
    // A watch cycle is a headless delivery: the same two explicit, distinct models are required,
    // even when the queue is empty right now.
    assertRunnerModelsConfigured(config);
    const useMockGitHub =
      options.driver === 'mock' ||
      (!options.driver && !options.copilotDriver && config.runner.driver === 'mock');
    const github =
      options.github ??
      (useMockGitHub ? new MockGitHubClient() : new GhCliGitHubClient(commandRunner));

    const label = options.label ?? config.runner.issueLabel;
    const specsDir = options.specsDir ?? DEFAULT_SPECS_DIR;
    const intervalSeconds = options.intervalSeconds ?? config.runner.pollIntervalSeconds;
    const maxIterations = options.once ? 1 : options.maxIterations;

    let stopped = false;
    let sleepTimer: NodeJS.Timeout | undefined;
    let wakeSleep: (() => void) | undefined;

    const requestStop = (): void => {
      stopped = true;
      if (sleepTimer !== undefined) {
        clearTimeout(sleepTimer);
        sleepTimer = undefined;
      }
      if (wakeSleep) {
        const resolve = wakeSleep;
        wakeSleep = undefined;
        resolve();
      }
    };

    process.on('SIGINT', requestStop);
    process.on('SIGTERM', requestStop);

    const sleep = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (stopped || ms <= 0) {
          resolve();
          return;
        }
        wakeSleep = resolve;
        sleepTimer = setTimeout(() => {
          sleepTimer = undefined;
          wakeSleep = undefined;
          resolve();
        }, ms);
      });

    const processed: RunResult[] = [];
    let iterations = 0;

    try {
      while (!stopped) {
        iterations += 1;
        const resumedIssueNumbers = new Set<number>();
        // UI-locked worktrees are skipped for the whole cycle: the old Runner never dispatches a
        // delivery (and never writes a Runner stop signal) while the UI exclusive writer lock is
        // active. The check is read-only and fails closed on corrupt/unreadable locks.
        if (await isUiLockActiveForWorktree(repoRoot, commandRunner)) {
          if (maxIterations !== undefined && iterations >= maxIterations) {
            break;
          }
          if (!stopped) {
            await sleep(intervalSeconds * 1000);
          }
          continue;
        }
        const ghAuthed = await github.isAuthenticated(repoRoot);

        // 1. Auto-resume paused GitHub issue runs once a human replies.
        let states = await listRunStates(repoRoot, config.runner.stateDir);
        if (ghAuthed) {
          for (const state of states) {
            if (stopped) {
              break;
            }
            if (state.status !== 'awaiting_clarification' || state.issueNumber === undefined) {
              continue;
            }
            const comments = await github.listIssueComments(repoRoot, state.issueNumber);
            const issue = await github.getIssue(repoRoot, state.issueNumber).catch(() => null);
            const reply = findLatestHumanReply(comments, state, {
              allowedAnswerAuthors: config.runner.allowedAnswerAuthors,
              issueAuthor: issue?.author,
            });
            if (!reply) {
              continue;
            }
            resumedIssueNumbers.add(state.issueNumber);
            const result = await runDelivery({
              cwd: repoRoot,
              input: String(state.issueNumber),
              resumeRunId: state.runId,
              answer: reply.body,
              driver: options.driver,
              copilotDriver: options.copilotDriver,
              git,
              github,
              runtime: options.runtime,
              commandRunner,
              runVerifyFn: options.runVerifyFn,
              runAuditFn: options.runAuditFn,
              runEvidenceFn: options.runEvidenceFn,
              configPath: options.configPath,
            });
            processed.push(result);
          }
        }

        // 2. Refresh state snapshot after any resumes before dispatching new work.
        states = await listRunStates(repoRoot, config.runner.stateDir);
        const blockedIssueNumbers = new Set<number>(resumedIssueNumbers);
        for (const state of states) {
          if (state.issueNumber !== undefined && SKIP_STATUSES.has(state.status)) {
            blockedIssueNumbers.add(state.issueNumber);
          }
        }

        // 3. Poll labeled GitHub issues.
        if (!stopped && ghAuthed) {
          const issues = await github.listIssuesByLabel(repoRoot, label);
          for (const issue of issues) {
            if (stopped) {
              break;
            }
            if (blockedIssueNumbers.has(issue.number)) {
              continue;
            }
            blockedIssueNumbers.add(issue.number);
            const result = await runDelivery({
              cwd: repoRoot,
              input: String(issue.number),
              driver: options.driver,
              copilotDriver: options.copilotDriver,
              git,
              github,
              runtime: options.runtime,
              commandRunner,
              runVerifyFn: options.runVerifyFn,
              runAuditFn: options.runAuditFn,
              runEvidenceFn: options.runEvidenceFn,
              configPath: options.configPath,
            });
            processed.push(result);
          }
        }

        // 4. Poll local markdown specs under specsDir.
        if (!stopped) {
          const refreshedStates = await listRunStates(repoRoot, config.runner.stateDir);
          const blockedSpecPaths = await collectBlockedSpecPaths(repoRoot, refreshedStates);
          const specFiles = await discoverLocalSpecs(repoRoot, specsDir);

          for (const specFile of specFiles) {
            if (stopped) {
              break;
            }
            const canonical = await canonicalizeCandidatePath(repoRoot, specFile);
            if (blockedSpecPaths.has(canonical)) {
              continue;
            }
            blockedSpecPaths.add(canonical);
            const result = await runDelivery({
              cwd: repoRoot,
              input: specFile,
              driver: options.driver,
              copilotDriver: options.copilotDriver,
              git,
              github,
              runtime: options.runtime,
              commandRunner,
              runVerifyFn: options.runVerifyFn,
              runAuditFn: options.runAuditFn,
              runEvidenceFn: options.runEvidenceFn,
              configPath: options.configPath,
            });
            processed.push(result);
          }
        }

        if (maxIterations !== undefined && iterations >= maxIterations) {
          break;
        }

        if (!stopped) {
          await sleep(intervalSeconds * 1000);
        }
      }
    } finally {
      if (sleepTimer !== undefined) {
        clearTimeout(sleepTimer);
        sleepTimer = undefined;
      }
      process.off('SIGINT', requestStop);
      process.off('SIGTERM', requestStop);
    }

    return {
      ok: processed.every((result) => result.ok),
      iterations,
      processed,
    };
  } catch (err) {
    await recordDiagnosticEvent({
      root: repoRoot,
      level: 'error',
      event: 'watch.error',
      command: 'watch',
      argv: options.once ? ['watch', '--once'] : ['watch'],
      error: err,
      summary: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
