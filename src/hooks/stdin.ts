export async function readOptionalStdin(
  maxIdleMs = 50,
  maxReadMs = 250,
): Promise<string | undefined> {
  if (process.stdin.isTTY || process.stdin.readableEnded || process.stdin.destroyed) {
    return undefined;
  }

  return new Promise<string | undefined>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let idleTimer: NodeJS.Timeout | undefined;
    let maxTimer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (maxTimer !== undefined) {
        clearTimeout(maxTimer);
        maxTimer = undefined;
      }
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      process.stdin.pause();
    };

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      resolve(text.length > 0 ? text : undefined);
    };

    const resetIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
      }
      idleTimer = setTimeout(finish, maxIdleMs);
      idleTimer.unref();
    };

    const onData = (chunk: Buffer | string): void => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      resetIdleTimer();
    };

    const onEnd = (): void => {
      finish();
    };

    const onError = (): void => {
      finish();
    };

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();

    resetIdleTimer();
    maxTimer = setTimeout(finish, maxReadMs);
    maxTimer.unref();
  });
}
