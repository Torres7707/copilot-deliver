import { type Command } from 'commander';
import { uiExitCodeForEnvelope, UiProtocolError, type UiEnvelope } from '../ui/protocol.js';
import {
  prepareUiDraftInput,
  runUiCommand,
  type RunUiCommandOptions,
} from '../ui/transition.js';
import { stripLeadingNodeEntries, writeJson } from './shared.js';

const FORBIDDEN_UI_FLAGS: ReadonlySet<string> = new Set([
  '--approved',
  '--approve',
  '--success',
  '--verdict',
  '--model',
  '--commit-sha',
  '--commitsha',
  '--head',
  '--path',
  '--waive',
  '--config',
  '--shell',
  '--auto-approve',
  '--autoapprove',
  '--force',
  '--trusted',
  '--write-mode',
  '--sign',
  '--mark-verified',
  '--output',
  '-o',
]);

/** Rejects self-approval / injection flags before Commander can treat them as unknown options. */
export function assertNoForbiddenUiCliArgs(argv: readonly string[]): void {
  const tokens = stripLeadingNodeEntries(argv);
  const uiIndex = tokens.findIndex((token) => token === 'ui');
  if (uiIndex < 0) {
    return;
  }
  const hits: string[] = [];
  for (const token of tokens.slice(uiIndex + 1)) {
    if (!token.startsWith('-')) {
      continue;
    }
    const eq = token.indexOf('=');
    const flag = (eq === -1 ? token : token.slice(0, eq)).toLowerCase();
    if (FORBIDDEN_UI_FLAGS.has(flag)) {
      hits.push(flag);
    }
  }
  if (hits.length > 0) {
    throw new UiProtocolError(`Forbidden ui CLI flag(s): ${hits.join(', ')}`, {
      reasonCode: 'POLICY_FORBIDDEN_FIELD',
      exitCode: 2,
      details: { flags: hits },
    });
  }
}

async function readUiStdin(maxIdleMs = 200, maxReadMs = 15_000): Promise<string | undefined> {
  if (process.stdin.isTTY || process.stdin.destroyed || process.stdin.readableEnded) {
    return undefined;
  }
  return new Promise<string | undefined>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let idleTimer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      process.stdin.off('data', onData);
      process.stdin.off('end', finish);
      process.stdin.off('error', finish);
      process.stdin.pause();
      resolve(chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : undefined);
    };
    const resetIdle = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(finish, maxIdleMs);
      idleTimer.unref();
    };
    const onData = (chunk: Buffer | string): void => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      resetIdle();
    };
    const maxTimer = setTimeout(finish, maxReadMs);
    maxTimer.unref();
    process.stdin.on('data', onData);
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
    resetIdle();
  });
}

function emitResult(result: unknown, asJson: boolean): void {
  if (asJson) {
    writeJson(result);
    return;
  }
  const envelope = result as Partial<UiEnvelope> & { path?: string };
  if (typeof envelope.path === 'string' && envelope.phase === undefined) {
    process.stdout.write(`${envelope.path}\n`);
    return;
  }
  process.stdout.write(
    `${String(envelope.phase ?? 'ok')} (${String(envelope.reasonCode ?? 'OK')}): ${String(envelope.userMessage ?? '')}\n`,
  );
}

function parseRev(value: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new UiProtocolError(`Invalid ui step --rev value "${value}". Expected a non-negative integer.`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new UiProtocolError(`Invalid ui step --rev value "${value}". Expected a non-negative integer.`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  return parsed;
}

function registerDraft(ui: Command, setExitCode: (code: number) => void): void {
  ui.command('draft')
    .description('Validate, freeze, and save an ignored spec draft (never docs/specs)')
    .option('--cwd <dir>', 'Repository directory')
    .option('--prepare-input', 'Create an ignored single-use stdin input file')
    .option('--target <path>', 'Target repo-relative docs/specs path')
    .option('--action <action>', 'Draft action (create|adopt)')
    .option('--input <source>', 'stdin marker (-) for create; argv bodies are forbidden')
    .option('--json', 'Output JSON envelope')
    .action(
      async (opts: {
        cwd?: string;
        prepareInput?: boolean;
        target?: string;
        action?: string;
        input?: string;
        json?: boolean;
      }) => {
        const cwd = opts.cwd ?? process.cwd();
        if (opts.prepareInput) {
          if (opts.target !== undefined || opts.action !== undefined || opts.input !== undefined) {
            throw new UiProtocolError(
              '--prepare-input cannot be combined with --target, --action, or --input',
              { reasonCode: 'INVALID_INPUT', exitCode: 1 },
            );
          }
          const prepared = await prepareUiDraftInput({ cwd });
          emitResult(prepared, Boolean(opts.json));
          setExitCode(0);
          return;
        }
        if (opts.action !== 'create' && opts.action !== 'adopt') {
          throw new UiProtocolError('ui draft --action must be create or adopt', {
            reasonCode: 'POLICY_FORBIDDEN_ACTION',
            exitCode: 2,
          });
        }
        if (typeof opts.target !== 'string' || opts.target.length === 0) {
          throw new UiProtocolError('ui draft requires --target <docs/specs/<slug>.md>', {
            reasonCode: 'INVALID_INPUT',
            exitCode: 1,
          });
        }
        const commandOptions: RunUiCommandOptions = {
          cwd,
          target: opts.target,
          action: opts.action,
        };
        if (opts.action === 'create') {
          if (opts.input !== '-') {
            throw new UiProtocolError(
              'ui draft create requires --input - and stdin only; argv bodies are forbidden',
              { reasonCode: 'POLICY_FORBIDDEN_FIELD', exitCode: 2 },
            );
          }
          const stdin = await readUiStdin();
          if (stdin !== undefined) {
            commandOptions.stdin = stdin;
          }
          commandOptions.input = '-';
        } else if (opts.input !== undefined) {
          throw new UiProtocolError('ui draft adopt reads the existing target and accepts no --input', {
            reasonCode: 'POLICY_FORBIDDEN_FIELD',
            exitCode: 2,
          });
        }
        const envelope = await runUiCommand('draft', commandOptions);
        emitResult(envelope, Boolean(opts.json));
        setExitCode(uiExitCodeForEnvelope(envelope as UiEnvelope));
      },
    );
}

function registerNext(ui: Command, setExitCode: (code: number) => void): void {
  ui.command('next')
    .description('Resolve or resume the single UI delivery run and return the next action')
    .option('--cwd <dir>', 'Repository directory')
    .option('--spec <path>', 'Explicit repo-relative spec path')
    .option('--run <id>', 'Resume/read a specific run id')
    .option('--redeliver', 'Explicitly start a new generation after a stale run')
    .option('--json', 'Output JSON envelope')
    .action(async (opts: { cwd?: string; spec?: string; run?: string; redeliver?: boolean; json?: boolean }) => {
      const envelope = await runUiCommand('next', {
        cwd: opts.cwd ?? process.cwd(),
        ...(opts.spec !== undefined ? { spec: opts.spec } : {}),
        ...(opts.run !== undefined ? { run: opts.run } : {}),
        ...(opts.redeliver ? { redeliver: true } : {}),
      });
      emitResult(envelope, Boolean(opts.json));
      setExitCode(uiExitCodeForEnvelope(envelope));
    });
}

function registerStep(ui: Command, setExitCode: (code: number) => void): void {
  ui.command('step')
    .description('Apply one fixed, journaled ui-v1 transition under the worktree lock')
    .option('--cwd <dir>', 'Repository directory')
    .requiredOption('--run <id>', 'Run ID')
    .requiredOption('--rev <n>', 'Expected run revision for compare-and-swap')
    .requiredOption('--action <action>', 'Fixed ui step action')
    .requiredOption('--op <opId>', 'Idempotency op id')
    .option('--input <source>', 'stdin marker (-) for JSON payload')
    .option('--json', 'Output JSON envelope')
    .action(
      async (opts: {
        cwd?: string;
        run: string;
        rev: string;
        action: string;
        op: string;
        input?: string;
        json?: boolean;
      }) => {
        let payloadText: string | undefined;
        if (opts.input !== undefined) {
          if (opts.input !== '-') {
            throw new UiProtocolError('ui step --input only accepts - (stdin)', {
              reasonCode: 'POLICY_FORBIDDEN_FIELD',
              exitCode: 2,
            });
          }
          payloadText = await readUiStdin();
        }
        const envelope = await runUiCommand('step', {
          cwd: opts.cwd ?? process.cwd(),
          run: opts.run,
          rev: parseRev(opts.rev),
          action: opts.action,
          op: opts.op,
          ...(payloadText !== undefined ? { input: payloadText } : {}),
        });
        emitResult(envelope, Boolean(opts.json));
        setExitCode(uiExitCodeForEnvelope(envelope));
      },
    );
}

function registerReport(ui: Command, setExitCode: (code: number) => void): void {
  ui.command('report')
    .description('Read-only persisted report and sealed packet facts (writes nothing)')
    .option('--cwd <dir>', 'Repository directory')
    .option('--run <id>', 'Run ID (optional when one run exists in scope)')
    .option('--json', 'Output JSON envelope')
    .action(async (opts: { cwd?: string; run?: string; json?: boolean }) => {
      const envelope = await runUiCommand('report', {
        cwd: opts.cwd ?? process.cwd(),
        ...(opts.run !== undefined ? { run: opts.run } : {}),
      });
      emitResult(envelope, Boolean(opts.json));
      setExitCode(uiExitCodeForEnvelope(envelope));
    });
}

export function registerUiCommand(program: Command, setExitCode: (code: number) => void): void {
  const ui = program
    .command('ui')
    .description('Chat-driven local delivery protocol (ui-v1): draft, next, step, report');
  registerDraft(ui, setExitCode);
  registerNext(ui, setExitCode);
  registerStep(ui, setExitCode);
  registerReport(ui, setExitCode);
}
