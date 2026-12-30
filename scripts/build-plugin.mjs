#!/usr/bin/env node
/* global console, process */
/**
 * Regenerate `plugins/copilot-deliver/` from the init templates and the root package version.
 *
 * The generated files are committed on purpose: awesome-copilot fetches the plugin
 * straight from an immutable git commit SHA and never runs this repository's build.
 *
 * Usage:
 *   node scripts/build-plugin.mjs           # write files
 *   node scripts/build-plugin.mjs --check   # exit 1 when the committed files drifted
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginModulePath = path.join(repoRoot, 'dist', 'plugin', 'package.js');

const { PLUGIN_ROOT, buildPluginFiles } = await import(pluginModulePath);

const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
const version = pkg.version;
if (typeof version !== 'string' || version.trim() === '') {
  throw new Error('Root package.json is missing a non-empty "version" field.');
}

const files = buildPluginFiles(version);
const pluginDir = path.join(repoRoot, PLUGIN_ROOT);
const checkOnly = process.argv.includes('--check');

if (checkOnly) {
  const drifted = [];
  for (const file of files) {
    const target = path.join(pluginDir, file.path);
    let current = null;
    try {
      current = await readFile(target, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (current !== file.content) {
      drifted.push(path.posix.join(PLUGIN_ROOT, file.path));
    }
  }
  if (drifted.length > 0) {
    console.error('plugins/copilot-deliver is out of date. Run `pnpm build:plugin` and commit the result.');
    for (const filePath of drifted) {
      console.error(`  - ${filePath}`);
    }
    process.exit(1);
  }
  console.log(`plugins/copilot-deliver (${version}) is up to date.`);
  process.exit(0);
}

await rm(pluginDir, { recursive: true, force: true });
for (const file of files) {
  const target = path.join(pluginDir, file.path);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, file.content, 'utf8');
  console.log(`wrote ${path.posix.join(PLUGIN_ROOT, file.path)}`);
}
console.log(`plugins/copilot-deliver (${version}) regenerated with ${files.length} files.`);
