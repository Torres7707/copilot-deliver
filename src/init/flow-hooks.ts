/** Hook-order-preserving merge for the generated VS Code hooks asset (T16). */
interface HookEntry {
  type?: unknown;
  command?: unknown;
  [key: string]: unknown;
}

interface HooksFile {
  version?: unknown;
  hooks?: Record<string, unknown>;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseHooks(raw: string): HooksFile | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as HooksFile) : null;
  } catch {
    return null;
  }
}

function entriesOf(hooks: Record<string, unknown>, event: string): HookEntry[] {
  const list = hooks[event];
  return Array.isArray(list) ? list.filter(isRecord).map((entry) => ({ ...entry })) : [];
}

function isManagedHookEntry(entry: HookEntry, subcommand: string): boolean {
  return (
    typeof entry.command === 'string' &&
    entry.command.includes('copilot-deliver') &&
    entry.command.includes(subcommand)
  );
}

/**
 * Merges generated managed hooks into an existing hooks.json while preserving user hook order,
 * unknown events and custom stop hooks. Missing managed events are appended only.
 */
export function mergeManagedHooks(
  existing: string | null,
  generated: string,
): { content: string; changed: boolean } {
  if (existing === null) {
    return { content: generated, changed: true };
  }
  if (existing === generated) {
    return { content: existing, changed: false };
  }
  const parsedExisting = parseHooks(existing);
  const parsedGenerated = parseHooks(generated);
  if (parsedExisting === null || parsedGenerated === null || !isRecord(parsedGenerated.hooks)) {
    return { content: generated, changed: true };
  }
  const existingHooks = isRecord(parsedExisting.hooks) ? parsedExisting.hooks : {};
  const generatedHooks = parsedGenerated.hooks;
  const mergedHooks: Record<string, unknown> = { ...existingHooks };
  let changed = parsedExisting.version !== 1 || !isRecord(parsedExisting.hooks);

  const managedPreTool = entriesOf(generatedHooks, 'preToolUse');
  const existingPreTool = entriesOf(existingHooks, 'preToolUse');
  if (existingPreTool.length === 0) {
    mergedHooks.preToolUse = managedPreTool;
    changed = true;
  } else {
    const hasManagedPreTool = existingPreTool.some((entry) =>
      isManagedHookEntry(entry, 'hook-pre-tool'),
    );
    if (!hasManagedPreTool && managedPreTool.length > 0) {
      mergedHooks.preToolUse = [...existingPreTool, ...managedPreTool];
      changed = true;
    } else {
      mergedHooks.preToolUse = existingPreTool;
    }
  }

  for (const event of ['stop', 'agentStop'] as const) {
    const managedEntries = entriesOf(generatedHooks, event);
    const existingEntries = entriesOf(existingHooks, event);
    if (existingEntries.length === 0) {
      mergedHooks[event] = managedEntries;
      changed = true;
    } else if (
      event === 'agentStop' &&
      !existingEntries.some((entry) => isManagedHookEntry(entry, 'hook-stop')) &&
      managedEntries.length > 0
    ) {
      mergedHooks[event] = [...existingEntries, ...managedEntries];
      changed = true;
    } else {
      mergedHooks[event] = existingEntries;
    }
  }

  if (!changed) {
    return { content: existing, changed: false };
  }
  const merged: HooksFile = { ...parsedExisting, version: 1, hooks: mergedHooks };
  return { content: `${JSON.stringify(merged, null, 2)}\n`, changed: true };
}
