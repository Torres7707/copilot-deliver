import path from 'node:path';
import type { ParsedShellSegment } from '../shell-parser.js';
import {
  DANGEROUS_ENV_VAR_NAMES,
  ENV_ASSIGNMENT_REGEX,
  ENV_DECLARATION_COMMANDS,
  ENV_DECL_NAME_REGEX,
  SHELL_CONTROL_KEYWORDS,
} from './constants.js';

export function stripShellPathPrefixes(token: string, realCwd: string): string {
  let value = token.trim().replace(/^['"]|['"]$/g, '');
  const eqMatch = /^(?:if|of|src|dest|target|path|file)=(.+)$/i.exec(value);
  if (eqMatch && eqMatch[1]) {
    value = eqMatch[1].trim().replace(/^['"]|['"]$/g, '');
  }
  value = value
    .replace(/^\$\(pwd\)\//i, `${realCwd}/`)
    .replace(/^`pwd`\//i, `${realCwd}/`)
    .replace(/^\$\{PWD\}\//, `${realCwd}/`)
    .replace(/^\$PWD\//, `${realCwd}/`)
    .replace(/^\$\(pwd\)$/i, realCwd)
    .replace(/^`pwd`$/i, realCwd)
    .replace(/^\$\{PWD\}$/, realCwd)
    .replace(/^\$PWD$/, realCwd);
  return value;
}

export function extractCommandBasename(token: string): string {
  const stripped = token.replace(/^['"]|['"]$/g, '').replaceAll('\\', '/');
  return path.posix.basename(stripped).toLowerCase();
}

export function stripPipelinePrefixKeywords(tokens: readonly string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) {
      break;
    }
    if (tok === '!') {
      idx += 1;
      continue;
    }
    if (extractCommandBasename(tok) === 'time') {
      idx += 1;
      while (idx < tokens.length && (tokens[idx] === '-p' || tokens[idx] === '--')) {
        const flag = tokens[idx];
        idx += 1;
        if (flag === '--') {
          break;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

export function splitLeadingEnvAssignments(tokens: readonly string[]): {
  rest: string[];
  hasDangerousEnvVar: boolean;
} {
  let idx = 0;
  let hasDangerousEnvVar = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) {
      break;
    }
    const match = ENV_ASSIGNMENT_REGEX.exec(tok);
    if (!match || !match[1]) {
      break;
    }
    if (DANGEROUS_ENV_VAR_NAMES.has(match[1].toUpperCase())) {
      hasDangerousEnvVar = true;
    }
    idx += 1;
  }
  return { rest: tokens.slice(idx), hasDangerousEnvVar };
}

export function unwrapDangerWrappers(tokens: readonly string[]): {
  tokens: string[];
  hasDangerousEnvVar: boolean;
  envSplitStrings: string[];
  chdirArgs: string[];
} {
  let current = [...tokens];
  let hasDangerousEnvVar = false;
  const envSplitStrings: string[] = [];
  const chdirArgs: string[] = [];

  for (let i = 0; i < 8; i += 1) {
    const envSplit = splitLeadingEnvAssignments(current);
    if (envSplit.hasDangerousEnvVar) {
      hasDangerousEnvVar = true;
    }
    current = envSplit.rest;
    const first = current[0];
    if (!first) {
      break;
    }
    if (first === '!' || SHELL_CONTROL_KEYWORDS.has(first)) {
      current = current.slice(1);
      continue;
    }
    const base = extractCommandBasename(first);
    if (base === 'corepack') {
      current = current.slice(1);
      continue;
    }
    if (base === 'busybox' || base === 'toybox') {
      let idx = 1;
      if (current[idx] === '--') {
        idx += 1;
      }
      if (idx < current.length) {
        current = current.slice(idx);
        continue;
      }
      break;
    }
    if (base === 'env') {
      let idx = 1;
      const splitParts: string[] = [];
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '--unset') {
          idx += 2;
          continue;
        }
        if (tok.startsWith('--unset=')) {
          idx += 1;
          continue;
        }
        if (tok === '--chdir') {
          const dir = current[idx + 1];
          if (dir !== undefined) {
            chdirArgs.push(dir);
          }
          idx += 2;
          continue;
        }
        if (tok.startsWith('--chdir=')) {
          chdirArgs.push(tok.slice('--chdir='.length));
          idx += 1;
          continue;
        }
        if (tok === '--split-string') {
          splitParts.push(current[idx + 1] ?? '');
          idx += 2;
          continue;
        }
        if (tok.startsWith('--split-string=')) {
          splitParts.push(tok.slice('--split-string='.length));
          idx += 1;
          continue;
        }
        if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 1) {
          const cluster = tok.slice(1);
          if (!/^[i0v]*(?:[uCS].*)?$/.test(cluster)) {
            break;
          }
          let consumedNext = false;
          for (let j = 0; j < cluster.length; j += 1) {
            const flag = cluster.charAt(j);
            if (flag === 'u') {
              if (j === cluster.length - 1) {
                consumedNext = true;
              }
              break;
            }
            if (flag === 'C') {
              const attached = cluster.slice(j + 1);
              if (attached.length > 0) {
                chdirArgs.push(attached);
              } else {
                const dir = current[idx + 1];
                if (dir !== undefined) {
                  chdirArgs.push(dir);
                }
                consumedNext = true;
              }
              break;
            }
            if (flag === 'S') {
              const attached = cluster.slice(j + 1);
              const payload = attached.length > 0 ? attached : (current[idx + 1] ?? '');
              if (attached.length === 0) {
                consumedNext = true;
              }
              splitParts.push(payload);
              break;
            }
          }
          idx += consumedNext ? 2 : 1;
          continue;
        }
        if (tok.startsWith('-')) {
          if (
            tok === '--ignore-environment' ||
            tok === '--null' ||
            tok === '--debug' ||
            tok === '--help' ||
            tok === '--version'
          ) {
            idx += 1;
            continue;
          }
          break;
        }
        const assign = ENV_ASSIGNMENT_REGEX.exec(tok);
        if (assign && assign[1]) {
          if (DANGEROUS_ENV_VAR_NAMES.has(assign[1].toUpperCase())) {
            hasDangerousEnvVar = true;
          }
          idx += 1;
          continue;
        }
        break;
      }
      if (splitParts.length > 0) {
        if (splitParts.length > 1 || !splitParts[0]) {
          envSplitStrings.push('');
        } else {
          const remaining = current.slice(idx);
          envSplitStrings.push(
            remaining.length > 0
              ? `${splitParts[0]} ${formatArgvCommand(remaining)}`
              : splitParts[0],
          );
        }
        current = [];
        break;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'command') {
      let idx = 1;
      let isLookupOnly = false;
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '-v' || tok === '-V') {
          isLookupOnly = true;
          break;
        }
        if (tok === '-p') {
          idx += 1;
          continue;
        }
        if (tok.startsWith('-') && !tok.startsWith('--') && /[vV]/.test(tok)) {
          isLookupOnly = true;
          break;
        }
        break;
      }
      if (isLookupOnly) {
        break;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'builtin' || base === 'exec' || base === 'nohup' || base === 'time') {
      let idx = 1;
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok.startsWith('-')) {
          if (base === 'exec' && tok === '-a') {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        break;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'sudo' || base === 'doas') {
      let idx = 1;
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '-u' || tok === '-g' || tok === '-C' || tok === '-p') {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'nice') {
      let idx = 1;
      if (current[idx] === '-n' && idx + 1 < current.length) {
        idx += 2;
      } else if (current[idx]?.startsWith('-n')) {
        idx += 1;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'timeout') {
      let idx = 1;
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '-k' || tok === '--kill-after' || tok === '-s' || tok === '--signal') {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      // Skip duration positional argument.
      if (idx < current.length) {
        idx += 1;
      }
      current = current.slice(idx);
      continue;
    }
    break;
  }

  return { tokens: current, hasDangerousEnvVar, envSplitStrings, chdirArgs };
}

export function findDangerousEnvDeclaration(tokens: readonly string[]): string | null {
  const first = tokens[0];
  if (!first) {
    return null;
  }
  const base = extractCommandBasename(first);
  if (ENV_DECLARATION_COMMANDS.has(base)) {
    let afterDoubleDash = false;
    for (const arg of tokens.slice(1)) {
      if (afterDoubleDash) {
        const match = ENV_DECL_NAME_REGEX.exec(arg);
        if (match && match[1] && DANGEROUS_ENV_VAR_NAMES.has(match[1].toUpperCase())) {
          return match[1];
        }
        continue;
      }
      if (arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (arg.startsWith('-') || arg.startsWith('+')) {
        continue;
      }
      const match = ENV_DECL_NAME_REGEX.exec(arg);
      if (match && match[1] && DANGEROUS_ENV_VAR_NAMES.has(match[1].toUpperCase())) {
        return match[1];
      }
    }
    return null;
  }
  if (base === 'set') {
    let isExport = false;
    for (const arg of tokens.slice(1)) {
      if (arg === '--') {
        continue;
      }
      if (arg === '--export' || (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('x'))) {
        isExport = true;
        continue;
      }
      if (arg.startsWith('-')) {
        continue;
      }
      if (isExport) {
        const match = ENV_DECL_NAME_REGEX.exec(arg);
        if (match && match[1] && DANGEROUS_ENV_VAR_NAMES.has(match[1].toUpperCase())) {
          return match[1];
        }
      }
      break;
    }
  }
  return null;
}

export function parseXargsTarget(tokens: readonly string[]): {
  targetTokens: string[];
  argFile: string | null;
} {
  const valueFlags = new Set([
    '-n',
    '-I',
    '-L',
    '-P',
    '-d',
    '-E',
    '-e',
    '-s',
    '-a',
    '-J',
    '-R',
    '-S',
    '-O',
    '--max-args',
    '--replace',
    '--max-replace-args',
    '--max-lines',
    '--max-procs',
    '--delimiter',
    '--eof',
    '--max-chars',
    '--arg-file',
  ]);
  const shortValueFlags = new Set(['n', 'I', 'L', 'P', 'd', 'E', 'e', 's', 'a', 'J', 'R', 'S', 'O']);
  let argFile: string | null = null;
  let idx = 1;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) {
      break;
    }
    if (tok === '--') {
      idx += 1;
      break;
    }
    if (!tok.startsWith('-') || tok === '-') {
      break;
    }
    if (tok.startsWith('--')) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx !== -1) {
        const key = tok.slice(0, eqIdx);
        if (key === '--arg-file') {
          argFile = tok.slice(eqIdx + 1);
        }
        idx += 1;
        continue;
      }
      if (valueFlags.has(tok)) {
        if (tok === '--arg-file' && tokens[idx + 1] !== undefined) {
          argFile = tokens[idx + 1] ?? null;
        }
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    const cluster = tok.slice(1);
    let consumedNext = false;
    for (let j = 0; j < cluster.length; j += 1) {
      const ch = cluster.charAt(j);
      if (shortValueFlags.has(ch)) {
        const attached = cluster.slice(j + 1);
        if (ch === 'a') {
          argFile = attached.length > 0 ? attached : (tokens[idx + 1] ?? null);
        }
        if (attached.length === 0) {
          consumedNext = true;
        }
        break;
      }
    }
    idx += consumedNext ? 2 : 1;
  }

  return { targetTokens: tokens.slice(idx), argFile };
}

export function isDangerousRmFlags(tokens: readonly string[]): { recursive: boolean; force: boolean } {
  let recursive = false;
  let force = false;
  for (const token of tokens.slice(1)) {
    if (token === '--') {
      break;
    }
    if (!token.startsWith('-')) {
      continue;
    }
    if (token === '--recursive') {
      recursive = true;
    } else if (token === '--force') {
      force = true;
    } else if (!token.startsWith('--')) {
      const flags = token.slice(1);
      if (flags.includes('r') || flags.includes('R')) {
        recursive = true;
      }
      if (flags.includes('f')) {
        force = true;
      }
    }
  }
  return { recursive, force };
}

export function isDangerousRmTarget(target: string): boolean {
  const trimmed = target.trim().replace(/^['"]|['"]$/g, '');
  return (
    trimmed === '/' ||
    trimmed === '/*' ||
    trimmed === '~' ||
    trimmed === '~/' ||
    trimmed === '.' ||
    trimmed === './' ||
    trimmed === './*' ||
    trimmed === '..' ||
    trimmed === '../' ||
    trimmed === '*' ||
    trimmed === '$HOME' ||
    trimmed === '${HOME}'
  );
}

export function extractSegmentPathCandidates(
  segment: ParsedShellSegment,
  realCwd: string,
): string[] {
  const expanded = new Set<string>();
  const addText = (text: string): void => {
    const cleanedWhole = stripShellPathPrefixes(text, realCwd);
    if (cleanedWhole.length > 0) {
      expanded.add(cleanedWhole);
    }
    for (const part of text.split(/[\s"'`=(),;&|<>:[\]{}]+/)) {
      const cleaned = stripShellPathPrefixes(part, realCwd);
      if (cleaned.length > 0) {
        expanded.add(cleaned);
      }
    }
  };

  for (const token of segment.tokens) {
    // Heredoc bodies embedded in command substitutions are data: scan the masked candidate
    // value so body text never becomes a protected-path candidate or pathspec.
    addText(token.pathValue);
  }
  for (const redirect of segment.redirects) {
    if (!redirect.isBenign) {
      const target = redirect.pathCandidateTarget ?? redirect.rawTarget;
      if (target) {
        addText(target);
      }
    }
  }
  return [...expanded];
}

export function hasEnvSplitString(tokens: readonly string[]): boolean {
  return tokens.some(
    (tok) =>
      tok === '-S' ||
      tok === '--split-string' ||
      tok.startsWith('--split-string=') ||
      /^-S\S/.test(tok),
  );
}

const SAFE_SHELL_ARG_REGEX = /^[^\s"'`$&|;<>()\\*?[\]{}~#!]+$/;

function shellQuoteArg(arg: string): string {
  if (SAFE_SHELL_ARG_REGEX.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/([\\"`$])/g, '\\$1')}"`;
}

export function formatArgvCommand(args: readonly string[]): string {
  if (args.every((arg) => arg.trim().length === 0)) {
    return '';
  }
  return args.map(shellQuoteArg).join(' ');
}
