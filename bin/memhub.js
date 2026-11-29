#!/usr/bin/env node
// CJS launcher for the ESM CLI (ADR-0024): npm installs `bin` as a symlink.
// When Node runs an ESM entry THROUGH a symlink, its relative imports
// (`./core/...`) resolve against the symlink's directory and die silently
// (exit 0, no output) on Linux. CJS module resolution uses realpath, so this
// tiny launcher hands off to the real ESM entry with correct base paths.
//
// The flag tells dist/cli.js's entry guard that this process IS a CLI
// invocation: process.argv[1] is this launcher, not dist/cli.js, so a
// path-based guard alone would make the installed `memhub` command exit 0
// with no output (the v0.1.57 regression).
process.env['MEMHUB_CLI_LAUNCHED'] = '1'
import('../dist/cli.js').catch((e) => {
  console.error(e)
  process.exit(1)
})
