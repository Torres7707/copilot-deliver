export interface TapLocation {
  file: string;
  line: number;
  column?: number;
}

export interface TapTestRecord {
  name: string;
  status: 'passed' | 'failed' | 'skipped' | 'todo';
  location?: TapLocation;
  error?: string;
  expected?: string;
  actual?: string;
  name2?: string;
  directive?: 'skip' | 'todo';
}

export interface TapTestCase {
  fullName: string;
  name: string;
  status: TapTestRecord['status'];
  location?: { file: string; line: number };
  error?: string;
  expected?: string;
  actual?: string;
  skip?: boolean;
  todo?: boolean;
}

interface TapBlock {
  location?: TapLocation;
  error?: string;
  expected?: string;
  actual?: string;
  name2?: string;
}

function parseYamlScalar(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === '~' || trimmed === 'null') {
    return undefined;
  }
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseBlockLocation(value: string): TapLocation | undefined {
  const parts = /^(.*?):(\d+)(?::(\d+))?$/.exec(value);
  if (!parts) return undefined;
  return {
    file: parts[1] ?? '',
    line: parseInt(parts[2] ?? '1', 10),
    ...(parts[3] !== undefined ? { column: parseInt(parts[3], 10) } : {}),
  };
}

export function parseTapReport(raw: string): TapTestCase[] {
  const lines = raw.split(/\r?\n/);
  const records: TapTestRecord[] = [];
  let pendingSubtest: string | undefined;
  let currentFile: string | undefined;
  let current: TapTestRecord | undefined;
  let block: TapBlock | undefined;
  let inYaml = false;
  let inStack = false;

  const flush = (): void => {
    if (current && block) {
      if (block.location) current.location = block.location;
      if (block.error !== undefined) current.error = block.error;
      if (block.expected !== undefined) current.expected = block.expected;
      if (block.actual !== undefined) current.actual = block.actual;
      if (block.name2 !== undefined) current.name2 = block.name2;
    }
    block = undefined;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    const subtest = /^#\s*Subtest:\s*(.*)$/i.exec(trimmed);
    if (subtest) {
      const label = subtest[1]?.trim() ?? '';
      if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(label)) {
        currentFile = label;
        pendingSubtest = undefined;
        continue;
      }
      pendingSubtest = label;
      continue;
    }
    const result = /^(not\s+ok|ok)\s+\d+\s*(?:-\s*)?(.*)$/i.exec(trimmed);
    if (result) {
      flush();
      let name = (result[2] ?? '').trim();
      let directive: 'skip' | 'todo' | undefined;
      const inline = /#\s*(skip|todo)\b/i.exec(name);
      if (inline) {
        directive = inline[1]?.toLowerCase() === 'skip' ? 'skip' : 'todo';
        name = name.slice(0, inline.index).trim();
      }
      const isOk = (result[1] ?? '').toLowerCase() === 'ok';
      current = {
        name: name || pendingSubtest || '',
        status: isOk ? (directive === 'skip' ? 'skipped' : directive === 'todo' ? 'todo' : 'passed') : 'failed',
        ...(directive !== undefined ? { directive } : {}),
      };
      records.push(current);
      pendingSubtest = undefined;
      block = undefined;
      inYaml = false;
      inStack = false;
      continue;
    }
    if (!current) continue;
    if (trimmed === '---' && !inYaml) {
      inYaml = true;
      inStack = false;
      block = {};
      continue;
    }
    if (trimmed === '...' && inYaml) {
      inYaml = false;
      inStack = false;
      flush();
      continue;
    }
    if (!inYaml || !block) continue;
    if (inStack) continue;
    if (trimmed === 'stack: |-' || trimmed === 'stack: |') {
      inStack = true;
      continue;
    }
    const locationMatch = /^location:\s*'?(.+?)'?$/.exec(trimmed);
    if (locationMatch) {
      const location = parseBlockLocation(locationMatch[1] ?? '');
      if (location) block.location = location;
      continue;
    }
    if (trimmed.startsWith('error:')) {
      const rest = trimmed.slice('error:'.length).trim();
      if (rest === '|-' || rest === '|') {
        const errorLines: string[] = [];
        let cursor = index + 1;
        let baseIndent: number | undefined;
        while (cursor < lines.length) {
          const next = lines[cursor] ?? '';
          if (next.trim().length === 0) {
            errorLines.push('');
            cursor += 1;
            continue;
          }
          const indent = next.length - next.trimStart().length;
          if (baseIndent === undefined) baseIndent = indent;
          if (indent < baseIndent) break;
          errorLines.push(next.slice(baseIndent).trimEnd());
          cursor += 1;
        }
        block.error = errorLines.join('\n').trim();
        index = cursor - 1;
      } else {
        block.error = parseYamlScalar(rest);
      }
      continue;
    }
    if (trimmed.startsWith('expected:')) {
      block.expected = parseYamlScalar(trimmed.slice('expected:'.length));
      continue;
    }
    if (trimmed.startsWith('actual:')) {
      block.actual = parseYamlScalar(trimmed.slice('actual:'.length));
      continue;
    }
    if (trimmed.startsWith('name:') && block.error !== undefined && block.location === undefined) {
      block.name2 = parseYamlScalar(trimmed.slice('name:'.length));
    }
  }
  flush();

  const cases: TapTestCase[] = [];
  for (const record of records) {
    if (record.name.length === 0) continue;
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(record.name)) continue;
    const file = record.location?.file ?? record.name2 ?? currentFile;
    cases.push({
      fullName: record.name,
      name: record.name,
      status: record.status,
      ...(file !== undefined
        ? { location: { file, line: record.location?.line ?? 1 } }
        : {}),
      ...(record.error !== undefined && record.error.length > 0 ? { error: record.error } : {}),
      ...(record.expected !== undefined ? { expected: record.expected } : {}),
      ...(record.actual !== undefined ? { actual: record.actual } : {}),
      skip: record.status === 'skipped' || record.directive === 'skip',
      todo: record.status === 'todo' || record.directive === 'todo',
    });
  }
  return cases;
}
