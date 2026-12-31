import {
  AWK_ALLOWED_LONG_FLAGS,
  AWK_ALLOWED_SHORT_FLAGS,
  AWK_UNSAFE_PROGRAM_REGEX,
  FIND_DANGEROUS_FLAGS,
  INLINE_COMMAND_INTERPRETERS,
  NESTED_POSIX_SHELLS,
  NESTED_PWSH_SHELLS,
  READ_ONLY_FILTER_BASES,
  SED_ADDRESS_REGEX,
  SED_SAFE_COMMAND_LETTERS,
} from './constants.js';
import { extractCommandBasename } from './shell-wrappers.js';

export function isSafeSedScript(script: string): boolean {
  if (script.trim().length === 0) {
    return false;
  }
  const parts = script
    .split(/[;\n{}]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return false;
  }
  for (const part of parts) {
    if (part.startsWith('#')) {
      continue;
    }
    let rest = part;
    const addr = SED_ADDRESS_REGEX.exec(rest);
    if (addr) {
      rest = rest.slice(addr[0].length).trim();
    }
    if (rest.length === 0) {
      // Address-only fragment produced by splitting a `{ ... }` block opener.
      continue;
    }
    const cmd = rest.charAt(0);
    if (cmd === 's' || cmd === 'y') {
      const delim = rest.charAt(1);
      if (!delim || /[\s\\]/.test(delim)) {
        return false;
      }
      let i = 2;
      let sections = 0;
      while (i < rest.length && sections < 2) {
        const ch = rest.charAt(i);
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === delim) {
          sections += 1;
        }
        i += 1;
      }
      if (sections < 2) {
        return false;
      }
      const flags = rest.slice(i);
      if (!/^[A-Za-z0-9]*$/.test(flags) || /[wWeE]/.test(flags)) {
        return false;
      }
      continue;
    }
    if (!SED_SAFE_COMMAND_LETTERS.has(cmd)) {
      return false;
    }
  }
  return true;
}

export function isSafeFindInvocation(tokens: readonly string[]): boolean {
  for (const arg of tokens.slice(1)) {
    const flag = arg.split('=')[0] ?? arg;
    if (FIND_DANGEROUS_FLAGS.has(flag)) {
      return false;
    }
  }
  return true;
}

export function findTargetsProtectedPathCheck(tokens: readonly string[]): string[] {
  const paths: string[] = [];
  for (const arg of tokens.slice(1)) {
    if (arg === '--') {
      continue;
    }
    if (arg.startsWith('-') || arg === '!' || arg === '(' || arg === ')') {
      break;
    }
    paths.push(arg);
  }
  return paths.length > 0 ? paths : ['.'];
}

export function isReadOnlySedInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  const flagScripts: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (afterDoubleDash) {
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg === '--in-place' || arg.startsWith('--in-place=')) {
      return false;
    }
    if (arg === '--file' || arg.startsWith('--file=')) {
      return false;
    }
    if (arg === '--expression') {
      const value = args[i + 1];
      if (value === undefined) {
        return false;
      }
      flagScripts.push(value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--expression=')) {
      flagScripts.push(arg.slice('--expression='.length));
      continue;
    }
    if (arg.startsWith('--')) {
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1);
      if (cluster.includes('i') || cluster.includes('f')) {
        return false;
      }
      const eIdx = cluster.indexOf('e');
      if (eIdx !== -1) {
        const attached = cluster.slice(eIdx + 1);
        if (attached.length > 0) {
          flagScripts.push(attached);
        } else {
          const value = args[i + 1];
          if (value === undefined) {
            return false;
          }
          flagScripts.push(value);
          i += 1;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  const scripts = [...flagScripts];
  if (flagScripts.length === 0) {
    const first = positionals.shift();
    if (first === undefined) {
      return false;
    }
    scripts.push(first);
  }
  if (scripts.length === 0) {
    return false;
  }
  return scripts.every((script) => isSafeSedScript(script));
}

export function isReadOnlyAwkInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  const programs: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const base = arg.split('=')[0] ?? arg;
      if (!AWK_ALLOWED_LONG_FLAGS.has(base)) {
        return false;
      }
      if (!arg.includes('=') && (base === '--field-separator' || base === '--assign')) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1);
      const first = cluster.charAt(0);
      if (first === 'F' || first === 'v') {
        // -F: / -v x=1: the remainder is an attached value, otherwise the next arg is.
        if (cluster.length === 1) {
          i += 1;
        }
        continue;
      }
      for (const ch of cluster) {
        if (!AWK_ALLOWED_SHORT_FLAGS.has(ch)) {
          return false;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  if (programs.length === 0) {
    const first = positionals.shift();
    if (first === undefined) {
      return false;
    }
    programs.push(first);
  }
  return programs.every((program) => !AWK_UNSAFE_PROGRAM_REGEX.test(program));
}

export function hasSedInPlaceFlag(tokens: readonly string[]): boolean {
  return tokens.slice(1).some(
    (arg) =>
      arg === '--in-place' ||
      arg.startsWith('--in-place=') ||
      (arg.startsWith('-') && !arg.startsWith('--') && /i/.test(arg.slice(1))),
  );
}

export function usesExternalScriptFile(base: string, tokens: readonly string[]): boolean {
  if (base !== 'sed' && base !== 'awk' && base !== 'gawk' && base !== 'mawk') {
    return false;
  }
  return tokens.slice(1).some(
    (arg) =>
      arg === '-f' ||
      arg === '--file' ||
      arg.startsWith('--file=') ||
      (arg.startsWith('-') && !arg.startsWith('--') && /f/.test(arg.slice(1))),
  );
}

const PYTHON_STRING_LITERAL_REGEX = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;

function isSafePythonPrintStatement(statement: string): boolean {
  const match = /^print\s*\(([\s\S]*)\)$/.exec(statement.trim());
  if (!match) {
    return false;
  }
  const rest = (match[1] ?? '').replace(PYTHON_STRING_LITERAL_REGEX, '');
  if (/[A-Za-z_]/.test(rest)) {
    return false;
  }
  if (/[[\]{}<>=|$;:\\]/.test(rest)) {
    return false;
  }
  return true;
}

export function isReadOnlyXxdInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  let positionals = 0;
  for (const arg of args) {
    if (arg === '--') {
      continue;
    }
    if (arg === '-r' || arg === '--reverse' || /^-[a-zA-Z]*r/.test(arg)) {
      return false;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    positionals += 1;
  }
  return positionals <= 1;
}

export function hasInlineCommandFlag(base: string, tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  if (NESTED_POSIX_SHELLS.has(base) || NESTED_PWSH_SHELLS.has(base)) {
    return args.some(
      (arg) =>
        /^-[a-zA-Z]*c$/.test(arg) ||
        /^-[a-zA-Z]*c[^a-zA-Z]/.test(arg) ||
        /^-(?:command|encodedcommand)$/i.test(arg),
    );
  }
  if (INLINE_COMMAND_INTERPRETERS.has(base)) {
    return args.some(
      (arg) =>
        /^-[a-zA-Z]*[ep]$/.test(arg) ||
        arg === '--eval' ||
        arg.startsWith('--eval=') ||
        arg === '--execute',
    );
  }
  return false;
}

export function isReadOnlyPythonInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  if (args.length !== 2 || args[0] !== '-c') {
    return false;
  }
  const code = args[1];
  if (code === undefined || code.trim().length === 0) {
    return false;
  }
  const statements = code
    .split(/[;\n]/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  if (statements.length === 0) {
    return false;
  }
  return statements.every((statement) => isSafePythonPrintStatement(statement));
}

export function isReadOnlyFilterCommand(tokens: readonly string[]): boolean {
  const first = tokens[0];
  if (!first) {
    return false;
  }
  const base = extractCommandBasename(first);
  if (base === 'sed') {
    return isReadOnlySedInvocation(tokens);
  }
  if (base === 'awk' || base === 'gawk' || base === 'mawk') {
    return isReadOnlyAwkInvocation(tokens);
  }
  if (base === 'python' || base === 'python3') {
    return isReadOnlyPythonInvocation(tokens);
  }
  if (base === 'xxd') {
    return isReadOnlyXxdInvocation(tokens);
  }
  if (base === 'base64') {
    return !tokens.slice(1).some(
      (arg) =>
        arg === '-o' ||
        arg === '--output' ||
        arg.startsWith('--output=') ||
        (/^-[a-zA-Z]*o/.test(arg) && arg.length > 2),
    );
  }
  if (!READ_ONLY_FILTER_BASES.has(base)) {
    return false;
  }
  const args = tokens.slice(1);
  if (base === 'rg') {
    return !args.some((arg) => arg === '--pre' || arg.startsWith('--pre='));
  }
  if (base === 'sort') {
    return !args.some(
      (arg) =>
        arg === '-o' ||
        arg === '--output' ||
        arg.startsWith('--output=') ||
        arg === '-T' ||
        arg === '--temporary-directory' ||
        arg.startsWith('--temporary-directory=') ||
        arg === '--compress-program' ||
        arg.startsWith('--compress-program=') ||
        (/^-[a-zA-Z]*[oT]/.test(arg) && arg.length > 2),
    );
  }
  if (base === 'uniq') {
    const nonFlagArgs = args.filter((arg) => arg !== '--' && !arg.startsWith('-'));
    const dashCount = args.filter((arg) => arg === '-').length;
    return nonFlagArgs.length === 0 && dashCount === 0;
  }
  if (base === 'less' || base === 'more') {
    return !args.some((arg) => /^-[oO]/.test(arg) || /^--log-file/i.test(arg));
  }
  return true;
}

export function isSafePipeFilter(tokens: readonly string[]): boolean {
  return isReadOnlyFilterCommand(tokens);
}
