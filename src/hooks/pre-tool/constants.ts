export const ALWAYS_PROTECTED_PATHS: readonly string[] = [
  '.github/hooks/',
  '.github/workflows/',
  '.git/',
  'schemas/',
  'scripts/verify.sh',
  '.copilot-deliver.json',
  'docs/specs/',
];

export const ALWAYS_PROTECTED_ANCESTORS: readonly string[] = [
  '.github',
  '.git',
  'scripts',
  'schemas',
  'docs',
  'tests',
];

export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'readfile',
  'view',
  'view_file',
  'get_file',
  'search',
  'grep',
  'grep_search',
  'find_files',
  'find_by_name',
  'list_dir',
  'list_directory',
  'list_files',
  'glob',
  'codebase_search',
  'semantic_search',
  'file_search',
  'text_search',
  'copilot_readfile',
  'copilot_read_file',
  'copilot_listdirectory',
  'copilot_findfiles',
  'copilot_findtextinfiles',
  'view_file_outline',
  'view_code_item',
  'list_code_usages',
  'get_errors',
  'get_changed_files',
  'read_notebook',
  'ask_user',
]);

export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'shell',
  'bash',
  'sh',
  'zsh',
  'powershell',
  'terminal',
  'run_command',
  'run_in_terminal',
  'run_program',
  'execute',
  'exec',
  'command',
  'runshellcommand',
]);

export const SIMPLE_READ_COMMANDS: ReadonlySet<string> = new Set([
  'cat',
  'head',
  'tail',
  'ls',
  'stat',
  'wc',
  'grep',
  'rg',
  'nl',
  'diff',
  'file',
  'echo',
  'printf',
  'test',
  '[',
  'pwd',
  'which',
  'cd',
]);

export const SAFE_GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'diff',
  'status',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'check-ignore',
  'merge-base',
  'branch',
  'cat-file',
  'blame',
  'ls-tree',
  'rev-list',
  'show-ref',
  'describe',
  'diff-tree',
  'whatchanged',
  'shortlog',
  'name-rev',
]);

export const GIT_MUTATING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'checkout',
  'checkout-index',
  'restore',
  'switch',
  'reset',
  'apply',
  'am',
  'cherry-pick',
  'rebase',
  'merge',
  'revert',
  'pull',
  'mv',
  'rm',
  'read-tree',
  'update-index',
  'update-ref',
  'worktree',
  'filter-branch',
  'sparse-checkout',
  'prune',
  'gc',
  'repack',
  'tag',
  'notes',
  'stash',
  'submodule',
  'write-tree',
  'commit-tree',
  'hash-object',
]);

export const REPO_MUTATING_COMMANDS: ReadonlySet<string> = new Set([
  'cp',
  'mv',
  'tee',
  'rm',
  'chmod',
  'chown',
  'ln',
  'install',
  'dd',
  'touch',
  'truncate',
  'patch',
  'mkdir',
  'rmdir',
  'shred',
  'rsync',
]);

export const READ_ONLY_FILTER_BASES: ReadonlySet<string> = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'nl',
  'wc',
  'grep',
  'rg',
  'sort',
  'uniq',
  'cut',
  'tr',
  'jq',
  'echo',
  'printf',
  'column',
  'od',
  'xxd',
  'diff',
  'comm',
  'file',
  'stat',
  'md5sum',
  'sha256sum',
  'base64',
  'tac',
  'rev',
  'fold',
  'expand',
  'unexpand',
  'paste',
  'fmt',
  'strings',
  'hexdump',
]);

export const SED_SAFE_COMMAND_LETTERS: ReadonlySet<string> = new Set([
  'p',
  'P',
  'd',
  'D',
  'n',
  'N',
  'h',
  'H',
  'g',
  'G',
  'x',
  'q',
  'Q',
  '=',
  'l',
  'b',
  't',
  'T',
  ':',
  '#',
  'F',
  'z',
  'v',
]);

export const SED_ADDRESS_REGEX =
  /^(?:\s*(?:\d+|\$|\/(?:\\.|[^\\/])*\/|\\(?:\\.|[^\\])*\\)(?:\s*[,+~]\s*(?:[+-]?\d+|\$|\/(?:\\.|[^\\/])*\/|\\(?:\\.|[^\\])*\\))?\s*!?\s*)+/;

export const AWK_ALLOWED_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--field-separator',
  '--assign',
  '--posix',
  '--traditional',
  '--version',
  '--help',
  '--lint',
  '--characters-as-bytes',
]);

export const AWK_ALLOWED_SHORT_FLAGS: ReadonlySet<string> = new Set(['F', 'v']);

export const AWK_UNSAFE_PROGRAM_REGEX = /@|system|getline|close\s*\(|fflush|[|<>]/;

export const SAFE_DELIVERY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'run',
  'watch',
  'verify',
  'audit',
  'evidence',
  'checkpoint',
  'doctor',
  'hook-stop',
  'hook-pre-tool',
  'logs',
  '--version',
  '-v',
  '--help',
  '-h',
]);

export const ALLOWED_NODE_GATE_SCRIPTS: ReadonlySet<string> = new Set([
  'scripts/audit-gate.mjs',
  'scripts/verify-evidence.mjs',
  'scripts/ensure-copilot-deliver.mjs',
]);

export const SAFE_PKG_SCRIPTS: ReadonlySet<string> = new Set([
  'test',
  'test:e2e',
  'test:unit',
  'verify',
  'typecheck',
  'lint',
  'build',
]);

export const PKG_MANAGERS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn', 'bun']);

export const SHELL_MUTATORS_OR_INTERPRETERS: ReadonlySet<string> = new Set([
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'eval',
  'xargs',
  'source',
  'dd',
  'ln',
  'install',
  'sed',
  'awk',
  'tee',
  'cp',
  'mv',
  'rm',
  'chmod',
  'chown',
  'touch',
  'truncate',
  'patch',
]);

export const DANGEROUS_ENV_VAR_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'LESSOPEN',
  'LESSCLOSE',
  'LESS',
  'LESSEDIT',
  'LESSKEY',
  'AWKLIBPATH',
  'AWKPATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'IFS',
  'PROMPT_COMMAND',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_SEQUENCE_EDITOR',
  'GIT_EDITOR',
  'EDITOR',
  'VISUAL',
  'GIT_PAGER',
  'PAGER',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_ASKPASS',
  'PERL5OPT',
  'PERL5LIB',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'RUBYLIB',
  'NPM_CONFIG_SCRIPT_SHELL',
]);

export const SAFE_GIT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'core.quotepath',
  'color.ui',
  'user.name',
  'user.email',
  'commit.gpgsign',
  'diff.colormoved',
]);

export const NESTED_POSIX_SHELLS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
]);

export const NESTED_PWSH_SHELLS: ReadonlySet<string> = new Set(['pwsh', 'powershell']);
export const SHELL_OR_EVAL_BASES: ReadonlySet<string> = new Set([
  ...NESTED_POSIX_SHELLS,
  ...NESTED_PWSH_SHELLS,
  'eval',
  'source',
  '.',
  'busybox',
  'toybox',
]);
export const PIPED_PASSTHROUGH_WRAPPERS: ReadonlySet<string> = new Set([
  'ssh',
  'docker',
  'podman',
  'kubectl',
  'script',
]);
export const COMPOUND_START_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'while',
  'until',
  'for',
  'case',
  'select',
]);
export const COMPOUND_END_KEYWORDS: ReadonlySet<string> = new Set(['fi', 'done', 'esac']);
export const SHELL_CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
  'do',
  'then',
  'else',
  'elif',
  'if',
  'while',
  'until',
]);
export const DANGEROUS_INDIRECT_TARGETS: ReadonlySet<string> = new Set([
  'git',
  'rm',
  'eval',
  'find',
  'env',
  'sudo',
  'doas',
  'xargs',
  'parallel',
  'busybox',
  'toybox',
  ...NESTED_POSIX_SHELLS,
  ...NESTED_PWSH_SHELLS,
  ...SHELL_MUTATORS_OR_INTERPRETERS,
  ...PIPED_PASSTHROUGH_WRAPPERS,
]);
export const SHELL_META_OR_SPACE_REGEX = /[\s;&|<>`$()]/;
export const VERSIONED_DELIVERY_BASENAME_REGEX = /^copilot-deliver(?:@[^/]+)?$/i;

export const FIND_DANGEROUS_FLAGS: ReadonlySet<string> = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

export const GIT_COMMIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-m',
  '-F',
  '-C',
  '-c',
  '-t',
  '-u',
  '-S',
  '--message',
  '--file',
  '--reuse-message',
  '--reedit-message',
  '--template',
  '--untracked-files',
  '--gpg-sign',
  '--author',
  '--date',
  '--cleanup',
  '--fixup',
  '--squash',
  '--trailer',
  '--pathspec-from-file',
]);

export const GIT_BRANCH_MUTATING_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--force',
  '--delete',
  '--move',
  '--copy',
  '--edit-description',
  '--set-upstream-to',
  '--unset-upstream',
]);

export const ENV_ASSIGNMENT_REGEX = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/;
export const ENV_DECL_NAME_REGEX = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+?=.*)?$/;
export const ENV_DECLARATION_COMMANDS: ReadonlySet<string> = new Set([
  'export',
  'declare',
  'typeset',
  'local',
  'readonly',
]);
export const GLOB_OR_MAGIC_PATH_REGEX = /[*?[\]]/;

export const SINGLE_PATH_KEYS: readonly string[] = [
  'path',
  'filePath',
  'file_path',
  'target_file',
  'TargetFile',
  'target',
  'uri',
  'file',
  'newPath',
  'oldPath',
  'destination',
  'dest',
  'source',
  'src',
];

export const ARRAY_PATH_KEYS: readonly string[] = ['files', 'paths', 'targets', 'uris', 'edits'];

export const SEARCH_FIELD_KEYS: readonly string[] = [
  'query',
  'pattern',
  'include',
  'includes',
  'glob',
  'glob_pattern',
  'filter',
  'regex',
  'searchTerm',
];

export const ENV_BASENAME_REGEX = /^\.env(?:\..+)?$/i;
export const ENV_REF_REGEX =
  /(?:^|[\s"'`=:(/\\*{,])(\.env(?:\.(?:\*|[A-Za-z0-9._-]+))?)(?=$|[\s"'`):;,&|<>*},/])/gi;

export const INLINE_COMMAND_INTERPRETERS: ReadonlySet<string> = new Set([
  'node',
  'perl',
  'ruby',
  'deno',
  'bun',
  'php',
  'lua',
  'tclsh',
  'expect',
  'rscript',
  'jruby',
  'make',
]);

/**
 * Pipe stages that can write files. For these commands every file they can write is described by
 * MUTATOR_SPECS, so the per-target reasoning rule 7b already applies to repository writes can be
 * reused here: a stage is only acceptable when all of its write targets stay outside the
 * repository working tree and outside every protected path.
 */
export const WRITE_STAGE_PIPE_BASES: ReadonlySet<string> = new Set(['tee', 'cp', 'install', 'dd']);

export const MUTATOR_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-o',
  '-O',
  '-t',
  '-T',
  '-d',
  '-D',
  '-b',
  '-B',
  '-i',
  '-I',
  '-p',
  '-P',
  '-r',
  '-R',
  '-f',
  '-F',
  '-s',
  '-S',
  '-u',
  '-U',
  '--output',
  '--output-file',
  '--target-directory',
  '--directory',
  '--backup',
  '--backup-dir',
  '--input',
  '--reject-file',
  '--prefix',
  '--suffix',
  '--log-file',
]);

export const GIT_TAG_MUTATING_FLAGS: ReadonlySet<string> = new Set([
  '-d',
  '--delete',
  '-a',
  '--annotate',
  '-s',
  '--sign',
  '-f',
  '--force',
  '-m',
  '--message',
  '-F',
  '--file',
  '-u',
  '--local-user',
  '--create-reflog',
]);
