// Entry driver for diff-speed-01-run-20261126 (Node 22 runs `node /bot/main.ts`).
// Reads every case from /input/cases.json (or MAKEFUN_INPUT_DIR), answers
// each one alone with run() from solve.js, and writes /output/answers.json
// (or MAKEFUN_OUTPUT_DIR). No network, no clock, no randomness: the same
// input always produces the same bytes.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// V8's incremental marking off, set before solve.js is imported so all of
// its work runs under it (the rules allow an entry to tune V8 flags this way).
setFlagsFromString('--no-incremental-marking');

const { run } = await import(new URL('./solve.js', import.meta.url).href);

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8'));
const answers = [];
for (const c of cases) answers.push(run(c.input));
writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
