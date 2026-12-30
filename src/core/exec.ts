import { spawn } from 'node:child_process';

export interface CommandResult {
  command: string;
  args: string[];
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
}

export interface CommandRunner {
  run(cmd: string, args: string[], opts?: CommandOptions): Promise<CommandResult>;
  runShell(command: string, opts?: CommandOptions): Promise<CommandResult>;
}

export class NodeCommandRunner implements CommandRunner {
  run(cmd: string, args: string[], opts: CommandOptions = {}): Promise<CommandResult> {
    const start = performance.now();

    return new Promise<CommandResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let timeoutHandle: NodeJS.Timeout | undefined;
      let killHandle: NodeJS.Timeout | undefined;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      const finish = (exitCode: number, extraStderr?: string): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        if (killHandle !== undefined) {
          clearTimeout(killHandle);
        }
        const stderr = Buffer.concat(stderrChunks).toString('utf8') + (extraStderr ?? '');
        resolve({
          command: cmd,
          args: [...args],
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr,
          exitCode,
          durationMs: Math.round(performance.now() - start),
        });
      };

      const env: NodeJS.ProcessEnv = opts.env ? { ...process.env, ...opts.env } : process.env;

      let child;
      try {
        child = spawn(cmd, args, {
          cwd: opts.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const isNotFound =
          typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
        finish(isNotFound ? 127 : 1, message);
        return;
      }

      if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          killHandle = setTimeout(() => {
            if (!settled) {
              child.kill('SIGKILL');
            }
          }, 5000);
          killHandle.unref();
        }, opts.timeoutMs);
        timeoutHandle.unref();
      }

      child.stdout.on('data', (chunk: Buffer | string) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      child.stderr.on('data', (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });

      if (opts.input !== undefined) {
        child.stdin.write(opts.input);
      }
      child.stdin.end();

      child.on('error', (err: NodeJS.ErrnoException) => {
        const exitCode = err.code === 'ENOENT' ? 127 : 1;
        finish(exitCode, err.message);
      });

      child.on('close', (code) => {
        if (timedOut) {
          finish(124, `\nCommand timed out after ${opts.timeoutMs}ms`);
          return;
        }
        finish(code ?? 1);
      });
    });
  }

  runShell(command: string, opts: CommandOptions = {}): Promise<CommandResult> {
    if (process.platform === 'win32') {
      return this.run('cmd.exe', ['/d', '/s', '/c', command], opts);
    }
    return this.run('/bin/sh', ['-c', command], opts);
  }
}
