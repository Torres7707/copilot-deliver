import path from 'node:path';
import type { UiPolicyAction } from './ui-policy.js';

export const UI_STEP_ACTIONS: ReadonlySet<string> = new Set([
  'stage0_verdict',
  'answer_clarification',
  'prepare_tests',
  'record_red',
  'implement_slice',
  'run_gates',
  'request_repair',
  'retry',
  'commit',
  'finalize',
  'prepare_handoff',
  'recheck',
]);

export function readUiFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    if (arg === flag) {
      return args[i + 1];
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

function isCleanRepoRelativeMdPath(value: string): boolean {
  return (
    !value.startsWith('-') &&
    !value.includes('\0') &&
    !value.includes('\\') &&
    !path.posix.isAbsolute(value) &&
    !value.split('/').some((part) => part === '' || part === '.' || part === '..') &&
    value.endsWith('.md')
  );
}

export interface UiActionArgsCheck {
  ok: true;
}

export interface UiActionArgsError {
  ok: false;
  reason: string;
}

export function validateUiActionArgs(
  action: UiPolicyAction,
  args: readonly string[],
  context: { hasPreparedRedirect: boolean },
): UiActionArgsCheck | UiActionArgsError {
  if (action === 'draft') {
    const inputValue = readUiFlagValue(args, '--input');
    const actionValue = readUiFlagValue(args, '--action');
    const targetValue = readUiFlagValue(args, '--target');
    const prepareInput = args.includes('--prepare-input');
    if (prepareInput) {
      if (actionValue !== undefined || targetValue !== undefined || inputValue !== undefined) {
        return { ok: false, reason: '--prepare-input cannot be combined with --target, --action, or --input' };
      }
    } else if (actionValue !== 'create' && actionValue !== 'adopt') {
      return { ok: false, reason: 'ui draft --action must be create or adopt' };
    }
    if (actionValue === 'create' && inputValue !== '-') {
      return { ok: false, reason: 'ui draft create requires --input - and stdin only; argv bodies are forbidden' };
    }
    if (actionValue === 'create' && !context.hasPreparedRedirect) {
      return { ok: false, reason: 'ui draft create requires its single prepared stdin redirect' };
    }
    if (actionValue === 'adopt' && context.hasPreparedRedirect) {
      return { ok: false, reason: 'ui draft adopt reads the existing target and must not redirect stdin' };
    }
    if (!prepareInput && targetValue === undefined) {
      return { ok: false, reason: 'ui draft requires --target or --prepare-input' };
    }
    if (targetValue !== undefined) {
      if (targetValue.startsWith('-') || targetValue.includes('\0')) {
        return { ok: false, reason: 'unsafe ui draft target' };
      }
      if (
        targetValue.split('/').some((part) => part === '' || part === '.' || part === '..') ||
        path.posix.isAbsolute(targetValue) ||
        targetValue.includes('\\') ||
        targetValue.startsWith('.') ||
        targetValue.includes('..')
      ) {
        return { ok: false, reason: 'ui draft target must be a plain repo-relative path without traversal' };
      }
      if (actionValue === 'create' && !/^docs\/specs\/[a-z0-9][a-z0-9_-]*\.md$/.test(targetValue)) {
        return { ok: false, reason: 'ui draft create target must be a single-level docs/specs/<slug>.md' };
      }
    }
    return { ok: true };
  }
  if (action === 'step') {
    const actionValue = readUiFlagValue(args, '--action');
    const runValue = readUiFlagValue(args, '--run');
    const revValue = readUiFlagValue(args, '--rev');
    const opValue = readUiFlagValue(args, '--op');
    const inputValue = readUiFlagValue(args, '--input');
    if (!actionValue || !runValue || !revValue || !opValue) {
      return { ok: false, reason: 'ui step requires --run, --rev, --action, and --op' };
    }
    if (!UI_STEP_ACTIONS.has(actionValue)) {
      return { ok: false, reason: `ui step action "${actionValue}" is forbidden` };
    }
    if (inputValue !== undefined && inputValue !== '-') {
      return { ok: false, reason: 'ui step --input only accepts - (stdin)' };
    }
    return { ok: true };
  }
  if (action === 'next') {
    const specValue = readUiFlagValue(args, '--spec');
    if (specValue !== undefined && !isCleanRepoRelativeMdPath(specValue)) {
      return { ok: false, reason: 'ui next --spec must be a clean repo-relative .md path' };
    }
    return { ok: true };
  }
  if (action === 'report') {
    if (args.includes('--output') || args.includes('-o')) {
      return { ok: false, reason: 'ui report is pure read-only and accepts no output flag' };
    }
    return { ok: true };
  }
  return { ok: false, reason: 'unknown ui action' };
}
