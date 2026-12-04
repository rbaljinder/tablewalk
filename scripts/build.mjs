#!/usr/bin/env node
/**
 * Build the package: the server and shared modules with tsc (tsconfig.build.json) into dist/, the page with Vite
 * (vite.config.ts, over the installed @mistriwork/kit) into dist/client, then the bundle budget.
 *
 *   node scripts/build.mjs
 */
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const run = (command, args) => execFileSync(command, args, { cwd: ROOT, stdio: 'inherit' });

rmSync(join(ROOT, 'dist'), { recursive: true, force: true });
/* Checked: a build from a tag has not run `npm run check` first, and an emit that ignores a type error ships it.
   Invoked through `process.execPath` so Windows desktop builds do not fail trying to execute POSIX `.bin` shims. */
run(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json']);
run(process.execPath, [join(ROOT, 'node_modules/vite/bin/vite.js'), 'build', '--logLevel', 'warn']);

const expected = ['dist/server/index.js', 'dist/client/index.html', 'dist/client/index.workbench.html'];
const missing = expected.filter((file) => !existsSync(join(ROOT, file)));
if (missing.length) {
  console.error(`build: the build did not write ${missing.join(', ')}.`);
  process.exit(1);
}
run(process.execPath, ['scripts/bundle-budget.mjs']);
