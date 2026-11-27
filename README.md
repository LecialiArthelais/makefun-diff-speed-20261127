# Diff Speed — faster drop-in for makefun-diff 1.0.0

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/LecialiArthelais/makefun-diff-speed-20261127/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/LecialiArthelais/makefun-diff-speed-20261127/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A faster drop-in for make.fun's own **makefun-diff 1.0.0** for the
**diff-speed-01-run-20261126** bounty: `solve.js` (ES module, `run(input)`)
returns makefun-diff's exact patch for every `{ old, new }` input, and
`main.ts` (Node 22, built-ins only) answers every case with it. No packages,
no network, no clock, no randomness, nothing cached between cases — the same
input always produces the same bytes.

## Method

1. **Intern lines to integer ids** with an open-addressing table keyed by a
   cheap fingerprint (length + a few sampled code units), verified by exact
   string `===`. The fingerprint only picks the starting slot; collisions
   probe further, so interning is exact, not probabilistic. The table
   rehashes (doubles) past 70% load, so no input can make probing unbounded.
   Lines are scanned with `indexOf('\n')` and sliced (a V8 slice is a view,
   not a copy), and the slices double as the patch formatter's line text.
2. **Trim the common prefix and suffix** on ids — the spec's first step.
3. **Anchor the middle.** Maximal runs of consecutive LIS-critical
   unique-line matches (length ≥ 3) are kept as anchors, and the exact greedy
   Myers runs on each small segment between anchors. Criticality is counted
   per f-level (for a match on some LIS, g is forced to `L - f + 1`). Runs
   whose diagonal offset jumps by more than 20 from both neighbours are
   dropped — the signature of a moved block; dropping an anchor is always
   safe, its segment just grows. Below 2000 lines the plain exact Myers runs
   instead (cheap there, unconditionally correct).
4. **Myers itself is the spec's greedy search**: deletion wins ties, no edge
   diagonal trimming, snakes followed to the end, first path reaching both
   ends. Rows are `Int32Array`s, reused across segments via a pool.
5. **Format exactly like the reference** (header, hunks with 3 context
   lines, deletions before insertions, `%` for a bare last line), pushing
   `(op, slice)` pieces so each line's characters are copied once.

## Verified results (Node 22.23.5, 1 CPU, `--no-incremental-marking`)

| implementation | trimmed-mean CPU per set (4 cases) |
|---|---|
| house baseline (makefun-diff 1.0.0) | 1,515,460 µs |
| this entry (V8) | **~94,000 µs** |

**~16× faster than the baseline** on the practice set (1 warm-up + 9 timed
runs, trimmed mean dropping the 2 fastest and 2 slowest; 7 independent
bench invocations: 85,240 / 89,596 / 89,823 / 91,828 / 92,089 / 98,522 /
101,723 µs, mean 92,689 µs).

- Practice set: **4/4 byte-identical** to the oracle (kit scorer:
  `passed = 1, cases_passed = 4/4`).
- 84 generator cases (practice + 20 independently seeded hold-out sets):
  **84/84 identical** to the oracle.
- Random fuzz vs the reference: **6,000/6,000** small cases and **120/120**
  large generator-like cases passed, 0 failed.
- Determinism: two runs of `main.ts` write byte-identical `answers.json`.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` is plain JavaScript in a `.ts` file (no TypeScript-only syntax),
so it runs as-is under Node 22's type stripping. It reads
`$MAKEFUN_INPUT_DIR/cases.json` (default `/input`) and writes
`$MAKEFUN_OUTPUT_DIR/answers.json` (default `/output`).

## License

MIT — see [LICENSE](LICENSE).
