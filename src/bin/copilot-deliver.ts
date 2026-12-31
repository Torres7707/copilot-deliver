#!/usr/bin/env node
import { extractCliInvocation, runCli } from '../cli/index.js';
import { recordDiagnosticEventSync } from '../core/diagnostics.js';
import { formatRedactedError } from '../core/redaction.js';

const cliArgv = process.argv;
const cliInvocation = extractCliInvocation(cliArgv);
const cliAsJson = cliArgv.includes('--json');
const cliCwd = cliInvocation.cwd ?? process.cwd();
const cliCommand = cliInvocation.subcommand ?? 'copilot-deliver';
let handlingFatalError = false;

const handleFatalError = (err: unknown): void => {
  if (handlingFatalError) {
    return;
  }
  handlingFatalError = true;
  try {
    const formatted = formatRedactedError(err);
    const message = formatted.message || formatted.name || 'Unexpected fatal error';
    const code = formatted.code ?? 'UNCAUGHT_ERROR';
    recordDiagnosticEventSync({
      cwd: cliCwd,
      level: 'error',
      event: 'uncaught',
      command: cliCommand,
      argv: cliArgv,
      exitCode: 1,
      error: err,
      summary: message,
    });
    if (cliAsJson) {
      process.stderr.write(
        `${JSON.stringify({ ok: false, error: { code, message } }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`Error [${code}]: ${message}\n`);
    }
  } catch {
    // A fatal error handler must never throw or mask the original failure.
  } finally {
    process.exit(1);
  }
};

process.on('uncaughtException', (err) => {
  handleFatalError(err);
});

process.on('unhandledRejection', (reason) => {
  handleFatalError(reason);
});

try {
  const exitCode = await runCli(process.argv);
  process.exitCode = exitCode;
} catch (err) {
  handleFatalError(err);
}
