/**
 * A deliberately small YAML subset parser.
 *
 * The release workflow is the only YAML this project ships, and the tests must assert on its
 * *structure* (permissions, steps, run commands) instead of on regexes that would also match a
 * broken file. The parser supports exactly the constructs the workflow uses: block mappings,
 * block sequences, block scalars (| and >), comments, quoted and plain scalars. Anything else
 * throws, so a workflow that drifts into unsupported YAML fails the test loudly instead of
 * silently parsing into something else.
 */

export type YamlValue = string | number | boolean | null | YamlMapping | YamlValue[];

export interface YamlMapping {
  [key: string]: YamlValue;
}

interface YamlLine {
  indent: number;
  text: string;
  raw: string;
}

function stripComment(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('#')) {
    return '';
  }
  return text;
}

/**
 * Splits the entries of a flow collection on top-level commas only: nested collections and
 * quoted values keep their commas.
 */
function splitFlowEntries(inner: string): string[] {
  const entries: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | undefined;

  for (const character of inner) {
    if (quote !== undefined) {
      current += character;
      if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      current += character;
      continue;
    }
    if (character === '[' || character === '{') {
      depth += 1;
      current += character;
      continue;
    }
    if (character === ']' || character === '}') {
      depth -= 1;
      current += character;
      continue;
    }
    if (character === ',' && depth === 0) {
      entries.push(current);
      current = '';
      continue;
    }
    current += character;
  }

  if (quote !== undefined) {
    throw new Error('Unterminated quote in a flow collection');
  }
  if (depth !== 0) {
    throw new Error('Unbalanced delimiters in a flow collection');
  }
  entries.push(current);
  return entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

function parseScalar(raw: string): YamlValue {
  const value = raw.trim();
  if (value.length === 0) {
    return null;
  }
  if (value.startsWith('[') || value.startsWith('{')) {
    const closing = value.startsWith('[') ? ']' : '}';
    if (!value.endsWith(closing)) {
      throw new Error(`Unterminated flow collection: ${raw}`);
    }
    const inner = value.slice(1, -1).trim();
    if (inner.length === 0) {
      return value.startsWith('[') ? [] : {};
    }
    const entries = splitFlowEntries(inner);
    if (value.startsWith('[')) {
      return entries.map((entry) => parseScalar(entry));
    }
    const mapping: YamlMapping = {};
    for (const entry of entries) {
      const pair = splitKey(entry);
      if (pair === null) {
        throw new Error(`Unsupported flow mapping entry: ${entry}`);
      }
      mapping[pair.key] = parseScalar(pair.rest);
    }
    return mapping;
  }
  if (value.startsWith("'") || value.startsWith('"')) {
    const quote = value[0] ?? '';
    const end = value.indexOf(quote, 1);
    if (end === -1) {
      throw new Error(`Unterminated quoted scalar: ${raw}`);
    }
    const remainder = value.slice(end + 1).trim();
    if (remainder.length > 0) {
      throw new Error(`Unexpected content after a quoted scalar: ${raw}`);
    }
    return value.slice(1, end).replace(/''/g, "'").replace(/\\"/g, '"');
  }
  if (value.includes('"') || value.includes("'")) {
    throw new Error(`Unexpected quote in scalar: ${raw}`);
  }
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  if (value === 'null' || value === '~') {
    return null;
  }
  if (/^-?\d+$/.test(value)) {
    return Number.parseInt(value, 10);
  }
  return value;
}

function splitKey(text: string): { key: string; rest: string } | null {
  const match = /^([^:]+):(.*)$/.exec(text);
  if (!match) {
    return null;
  }
  const key = (match[1] ?? '').trim().replace(/^['"]|['"]$/g, '');
  return { key, rest: (match[2] ?? '').trim() };
}

export function parseYamlSubset(source: string): YamlValue {
  const lines: YamlLine[] = [];
  for (const raw of source.split(/\r?\n/)) {
    const withoutComment = stripComment(raw);
    if (withoutComment.trim().length === 0) {
      continue;
    }
    lines.push({
      indent: withoutComment.length - withoutComment.trimStart().length,
      text: withoutComment.trim(),
      raw: withoutComment,
    });
  }

  let cursor = 0;

  function parseBlockScalar(indent: number): string {
    const collected: string[] = [];
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line && line.indent > indent) {
        collected.push(line.raw.slice(indent + 2));
        cursor += 1;
        continue;
      }
      break;
    }
    return collected.join('\n');
  }

  function parseBlock(indent: number): YamlValue {
    const first = lines[cursor];
    if (!first || first.indent < indent) {
      return null;
    }
    if (first.text.startsWith('- ')) {
      const items: YamlValue[] = [];
      while (cursor < lines.length) {
        const line = lines[cursor];
        if (!line || line.indent !== indent || !line.text.startsWith('- ')) {
          break;
        }
        const inline = line.text.slice(2).trim();
        const pair = splitKey(inline);
        cursor += 1;
        if (pair === null) {
          items.push(parseScalar(inline));
          continue;
        }
        const mapping: YamlMapping = {};
        const childIndent = indent + 2;
        if (pair.rest === '|' || pair.rest === '>') {
          mapping[pair.key] = parseBlockScalar(childIndent);
        } else if (pair.rest.length > 0) {
          mapping[pair.key] = parseScalar(pair.rest);
        } else {
          mapping[pair.key] = parseBlock(childIndent);
        }
        const rest = parseMappingEntries(childIndent, mapping);
        items.push(rest);
      }
      return items;
    }

    const mapping: YamlMapping = {};
    return parseMappingEntries(indent, mapping);
  }

  function parseMappingEntries(indent: number, mapping: YamlMapping): YamlMapping {
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (!line || line.indent !== indent) {
        break;
      }
      const pair = splitKey(line.text);
      if (pair === null) {
        throw new Error(`Unsupported YAML line: ${line.text}`);
      }
      cursor += 1;
      if (pair.rest === '|' || pair.rest === '>') {
        mapping[pair.key] = parseBlockScalar(indent);
        continue;
      }
      if (pair.rest.length > 0) {
        mapping[pair.key] = parseScalar(pair.rest);
        continue;
      }
      const next = lines[cursor];
      if (next && next.indent > indent) {
        mapping[pair.key] = parseBlock(next.indent);
        continue;
      }
      if (next && next.indent === indent && next.text.startsWith('- ')) {
        mapping[pair.key] = parseBlock(indent);
        continue;
      }
      mapping[pair.key] = null;
    }
    return mapping;
  }

  const result = parseBlock(lines[0]?.indent ?? 0);
  if (cursor < lines.length) {
    throw new Error(`Unsupported YAML content near: ${lines[cursor]?.text ?? ''}`);
  }
  return result;
}
