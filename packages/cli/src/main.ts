#!/usr/bin/env node
// `ace` bin shell: run() does everything; this only sets the exit code.
import './load-env.js';
import { run } from './commands/index.js';

// exitCode, not process.exit(): stdout may still be flushing to a pipe.
process.exitCode = await run(process.argv.slice(2));
