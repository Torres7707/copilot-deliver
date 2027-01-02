export const UI_EVENT_ALIASES: Readonly<Record<string, 'preToolUse' | 'stop' | 'agentStop' | 'other'>> =
  {
    pretooluse: 'preToolUse',
    pretool: 'preToolUse',
    posttooluse: 'other',
    sessionstart: 'other',
    userpromptsubmitted: 'other',
    userpromptsubmit: 'other',
    stop: 'stop',
    agentstop: 'agentStop',
    subagentstop: 'other',
    subagentstart: 'other',
    precompact: 'other',
    sessionend: 'other',
    erroroccurred: 'other',
  };

function normalizeEventKey(key: string): string {
  return key.replaceAll('_', '').replaceAll('-', '').toLowerCase();
}

function stringEventValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function parseHookEventName(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return 'unknown';
  }
  const record = payload as Record<string, unknown>;
  const values: string[] = [];
  for (const key of ['hook_event_name', 'hookEventName', 'HookEventName', 'event', 'eventName']) {
    const raw = stringEventValue(record[key]);
    if (raw !== null) {
      values.push(raw);
    }
  }
  if (values.length === 0) {
    return 'unknown';
  }
  const normalized = values.map((value) => normalizeEventKey(value));
  const mapped = normalized.map((value) => UI_EVENT_ALIASES[value] ?? 'other');
  const first = mapped[0];
  if (!first) {
    return 'unknown';
  }
  const allSame = mapped.every((value) => value === first);
  return allSame ? first : 'other';
}

export function isExplicitUiEvent(payload: unknown): boolean {
  return parseHookEventName(payload) === 'preToolUse';
}

export function isRequiredUiEventAllowed(payload: unknown): boolean {
  const event = parseHookEventName(payload);
  return event === 'preToolUse' || event === 'unknown';
}

export function isUiPolicyEmptyPayload(payload: unknown): boolean {
  if (payload === undefined) {
    return true;
  }
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (trimmed.length === 0) {
      return true;
    }
    if (trimmed === '{}') {
      return true;
    }
    try {
      return isUiPolicyEmptyPayload(JSON.parse(trimmed) as unknown);
    } catch {
      return false;
    }
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  const meaningfulKeys = [
    'tool_name',
    'toolName',
    'ToolName',
    'tool_input',
    'toolInput',
    'ToolInput',
    'toolArgs',
    'tool_args',
    'ToolArgs',
    'ToolArgs',
    'input',
    'Input',
    'hook_event_name',
    'hookEventName',
    'HookEventName',
    'event',
    'eventName',
    'cwd',
    'Cwd',
    'sessionId',
    'session_id',
    'timestamp',
  ];
  for (const key of meaningfulKeys) {
    if (Object.hasOwn(record, key) && record[key] !== undefined) {
      return false;
    }
  }
  return true;
}

