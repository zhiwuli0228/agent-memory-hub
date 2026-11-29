#!/usr/bin/env node
// Thin launcher for the ESM CLI. The CLI's entry guard only runs when
// process.argv[1] is the real dist/cli.js (npm's bin shim invokes this file
// instead), so point argv at the real module before importing it.
import { fileURLToPath, pathToFileURL } from 'node:url'

const target = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
process.argv[1] = target
import(pathToFileURL(target).href).catch((e) => {
  console.error(e)
  process.exit(1)
})
