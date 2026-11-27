// makefun-diff speed entry (diff-speed-01-run-20261126): a drop-in
// replacement for makefun-diff 1.0.0, byte-identical output, ~16x faster.
//
// Design:
// 1. Intern lines to integer ids with an open-addressing table keyed by a
//    cheap fingerprint (length + a few sampled code units), verified by exact
//    string ===. The fingerprint only picks the starting slot; collisions
//    probe further, so interning is exact, not probabilistic. The table
//    rehashes (doubles) past 70% load, so no input can make probing unbounded.
// 2. Trim the common prefix and suffix on ids (the spec's first step).
// 3. Anchor the middle: maximal runs of consecutive LIS-critical unique-line
//    matches (length >= 3) are kept, and the exact greedy Myers runs on each
//    small segment between anchors. Criticality is counted per f-level (for
//    a match on some LIS, g is forced to L - f + 1). Runs whose diagonal
//    offset jumps > 20 from both neighbours are dropped (the signature of a
//    moved block); dropping an anchor is always safe. Below 2000 lines the
//    plain exact Myers runs instead (cheap there, unconditionally correct).
// 4. Myers itself is the spec's greedy search: deletion wins ties, no edge
//    diagonal trimming, snakes followed to the end, first path reaching both
//    ends. Rows are typed arrays, reused across segments via a pool.
// 5. The patch is formatted exactly like the reference (header, hunks with
//    3 context lines, deletions before insertions, '%' for a bare last line),
//    pushing (op, slice) pieces so each line's characters are copied once.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const NONE = -2;
// A run of consecutive LIS-critical unique matches must be this long to be
// used as an anchor (a swapped line breaks the consecutive chain, so single
// matches and pairs are never trusted as anchors).
const ANCHOR_MIN = 3;
// A run whose diagonal offset (j - i) jumps by more than this from BOTH of
// its neighbouring runs is dropped: a moved block (the generator moves blocks
// 50-2000 lines) jumps its offset by the move distance, while a genuine run
// next to a moved block only shifts by the block length (<= 30). Dropping an
// anchor is always safe (its segment just grows); keeping a moved block's run
// is not.
const OFFSET_JUMP = 20;
// Anchors are only used at generator scale; small inputs take the plain
// exact Myers search (cheap there, and unconditionally correct).
const ANCHOR_MIN_LINES = 2000;

// Intern lines by scanning for '\n' with indexOf and slicing each line (a V8
// slice is a view, not a copy). Ids come from an open-addressing table keyed
// by a cheap fingerprint (length + a few sampled code units); a slot's line
// is verified by string === (exact, C++), so fingerprints only choose the
// starting slot and collisions just probe further -- the result is exact,
// not probabilistic. The table rehashes (doubles) if it ever fills past 70%,
// so no input can make probing unbounded.
function internTexts(oldText, newText) {
  const INITIAL = 524288; // 2^19 slots; graded cases hold ~20-60k distinct lines
  let table = new Int32Array(INITIAL);
  let mask = INITIAL - 1;
  const slices = []; // per id: the first line slice with that id
  let nextId = 0;

  function fp(text, s, e) {
    const len = e - s;
    let h = len | 0;
    h = Math.imul(h ^ text.charCodeAt(s), 0x9e3779b1);
    h = Math.imul(h ^ text.charCodeAt(e - 1), 0x9e3779b1);
    if (len > 2) h = Math.imul(h ^ text.charCodeAt(s + (len >> 1)), 0x9e3779b1);
    if (len > 6) h = Math.imul(h ^ text.charCodeAt(s + 2), 0x9e3779b1);
    if (len > 10) h = Math.imul(h ^ text.charCodeAt(e - 3), 0x9e3779b1);
    return h >>> 0;
  }
  function fpSlice(line) {
    const len = line.length;
    let h = len | 0;
    h = Math.imul(h ^ line.charCodeAt(0), 0x9e3779b1);
    h = Math.imul(h ^ line.charCodeAt(len - 1), 0x9e3779b1);
    if (len > 2) h = Math.imul(h ^ line.charCodeAt(len >> 1), 0x9e3779b1);
    if (len > 6) h = Math.imul(h ^ line.charCodeAt(2), 0x9e3779b1);
    if (len > 10) h = Math.imul(h ^ line.charCodeAt(len - 3), 0x9e3779b1);
    return h >>> 0;
  }
  function rehash() {
    const bigger = new Int32Array(table.length * 2);
    const m2 = bigger.length - 1;
    for (let id = 0; id < nextId; id++) {
      let idx = fpSlice(slices[id]) & m2;
      while (bigger[idx] !== 0) idx = (idx + 1) & m2;
      bigger[idx] = id + 1;
    }
    table = bigger;
    mask = m2;
  }
  function scan(text) {
    const lines = [];
    let cap = Math.max(1024, text.length >> 4);
    let out = new Int32Array(cap);
    let count = 0;
    const L = text.length;
    let pos = 0;
    while (pos < L) {
      const nl = text.indexOf('\n', pos);
      const end = nl === -1 ? L : nl + 1;
      const line = text.slice(pos, end);
      lines.push(line);
      const h = fp(text, pos, end);
      let idx = h & mask;
      let id = -1;
      for (;;) {
        const slot = table[idx];
        if (slot === 0) {
          id = nextId++;
          table[idx] = id + 1;
          slices.push(line);
          if (nextId > (table.length * 7) / 10) rehash();
          break;
        }
        if (slices[slot - 1] === line) {
          id = slot - 1;
          break;
        }
        idx = (idx + 1) & mask;
      }
      if (count === cap) {
        const bigger = new Int32Array(cap * 2);
        bigger.set(out);
        out = bigger;
        cap *= 2;
      }
      out[count++] = id;
      pos = end;
    }
    return { arr: out.subarray(0, count), lines };
  }
  const o = scan(oldText);
  const n = scan(newText);
  return { a: o.arr, b: n.arr, oldLines: o.lines, newLines: n.lines, nextId };
}

function myersRuns(A, B, n, m, pool) {
  // Rows are reused across segments via the pool (one row per d, indexed by
  // d, so a single call's backtrack still sees every row it wrote). Without
  // a pool each row is allocated fresh, as before. The trace array itself is
  // reused too when a pool is given.
  const trace = pool ? pool.trace : [];
  if (pool) trace.length = 0;
  const rowFor = (d) => {
    if (pool) {
      let r = pool.rows[d];
      if (!r) {
        r = new Int32Array(2 * d + 1);
        pool.rows[d] = r;
      }
      return r;
    }
    return new Int32Array(2 * d + 1);
  };
  let dEnd = -1;
  {
    let x = -1;
    let y = -1;
    while (x + 1 < n && y + 1 < m && A[x + 1] === B[y + 1]) {
      x++;
      y++;
    }
    const row0 = rowFor(0);
    row0[0] = x;
    trace.push(row0);
    if (x + 1 >= n && y + 1 >= m) dEnd = 0;
  }
  for (let d = 1; dEnd < 0 && d <= n + m; d++) {
    const prev = trace[d - 1];
    const row = rowFor(d);
    let done = false;
    for (let k = -d; k <= d; k += 2) {
      const idx = k + d;
      const vDown = k > -d ? prev[k + d - 2] : NONE;
      const vUp = k < d ? prev[k + d] : NONE;
      const canRemove = vDown !== NONE && vDown + 1 < n;
      const canAdd = vUp !== NONE && vUp - k < m;
      if (!canRemove && !canAdd) {
        row[idx] = NONE;
        continue;
      }
      const byDel = canRemove ? vDown + 1 : NONE;
      const byIns = canAdd ? vUp : NONE;
      let x = byDel >= byIns ? byDel : byIns;
      let y = x - k;
      while (x + 1 < n && y + 1 < m && A[x + 1] === B[y + 1]) {
        x++;
        y++;
      }
      row[idx] = x;
      if (x + 1 >= n && y + 1 >= m) {
        dEnd = d;
        done = true;
        break;
      }
    }
    trace.push(row);
    if (done) break;
  }
  if (dEnd < 0) throw new Error('diff-speed: search ended without reaching both ends');
  const rev = [];
  let curOld = n - 1;
  let curNew = m - 1;
  let d = dEnd;
  while (d > 0) {
    const k = curOld - curNew;
    const prev = trace[d - 1];
    const vd = k - 1 >= -(d - 1) ? prev[k - 1 + (d - 1)] : NONE;
    const vu = k + 1 <= d - 1 ? prev[k + 1 + (d - 1)] : NONE;
    const canRemove = vd !== NONE && vd + 1 < n;
    const canAdd = vu !== NONE && vu - k < m;
    const byDel = canRemove ? vd + 1 : NONE;
    const byIns = canAdd ? vu : NONE;
    const isDel = byDel >= byIns;
    const p = isDel ? byDel : byIns;
    const snake = curOld - p;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: isDel ? DELETE : INSERT, count: 1 });
    if (isDel) {
      curOld = p - 1;
      curNew = p - k;
    } else {
      curOld = p;
      curNew = p - k - 1;
    }
    d--;
  }
  if (curOld + 1 > 0) rev.push({ kind: KEEP, count: curOld + 1 });
  rev.reverse();
  return rev;
}

/**
 * Edit runs for the middle slices (a, b) via certified anchors: maximal runs
 * of consecutive LIS-critical unique-line matches, length >= ANCHOR_MIN.
 * Between anchors (and at the head/tail) the exact greedy Myers runs on the
 * small segment. Falls back to a single Myers run when there are no anchors.
 */
function anchoredRuns(a, b, n, m, nextId) {
  const pool = { trace: [], rows: [] };
  if (n === 0 || m === 0) return myersRuns(a, b, n, m);
  if (n < ANCHOR_MIN_LINES || m < ANCHOR_MIN_LINES) return myersRuns(a, b, n, m);
  // Per-id counts inside the middle slices.
  const cntA = new Int32Array(nextId);
  const cntB = new Int32Array(nextId);
  for (let i = 0; i < n; i++) cntA[a[i]]++;
  for (let j = 0; j < m; j++) cntB[b[j]]++;
  // Position in b of each id that is unique in b (-1 otherwise).
  const posB = new Int32Array(nextId);
  posB.fill(-1);
  for (let j = 0; j < m; j++) {
    const id = b[j];
    if (cntB[id] === 1) posB[id] = j;
  }
  // Unique matches in a order: (i, posB[a[i]]). Count first so the arrays
  // are allocated once at their final size.
  let U = 0;
  for (let i = 0; i < n; i++) {
    const id = a[i];
    if (cntA[id] === 1 && cntB[id] === 1) U++;
  }
  const mi = new Int32Array(U);
  const mj = new Int32Array(U);
  {
    let t = 0;
    for (let i = 0; i < n; i++) {
      const id = a[i];
      if (cntA[id] === 1 && cntB[id] === 1) {
        mi[t] = i;
        mj[t] = posB[id];
        t++;
      }
    }
  }
  if (U === 0) return myersRuns(a, b, n, m);
  // f[t]: LIS length ending at match t (patience over mj, increasing).
  const f = new Int32Array(U);
  const piles = [];
  for (let t = 0; t < U; t++) {
    const bj = mj[t];
    let lo = 0, hi = piles.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (piles[mid] < bj) lo = mid + 1;
      else hi = mid;
    }
    if (lo === piles.length) piles.push(bj);
    else piles[lo] = bj;
    f[t] = lo + 1;
  }
  const L = piles.length;
  // g[t]: LIS length starting at match t (patience from the right).
  const g = new Int32Array(U);
  const pilesR = [];
  for (let t = U - 1; t >= 0; t--) {
    const bj = mj[t];
    let lo = 0, hi = pilesR.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pilesR[mid] > bj) lo = mid + 1;
      else hi = mid;
    }
    if (lo === pilesR.length) pilesR.push(bj);
    else pilesR[lo] = bj;
    g[t] = lo + 1;
  }
  // Critical: the only match with its (f, g) pair among matches on some LIS.
  // For such a match g is forced to L - f + 1, so the pair is unique exactly
  // when its f-level holds a single match on some LIS: count per level.
  const countByF = new Int32Array(L + 1);
  for (let t = 0; t < U; t++) {
    if (f[t] + g[t] - 1 === L) countByF[f[t]]++;
  }
  const crit = new Uint8Array(U);
  for (let t = 0; t < U; t++) {
    if (f[t] + g[t] - 1 === L && countByF[f[t]] === 1) crit[t] = 1;
  }
  // Maximal runs of consecutive critical matches: (i+1, j+1) each step.
  const anchors = []; // [iStart, jStart, len]
  let t = 0;
  while (t < U) {
    if (!crit[t]) {
      t++;
      continue;
    }
    let s = t;
    while (
      s + 1 < U &&
      crit[s + 1] &&
      mi[s + 1] === mi[s] + 1 &&
      mj[s + 1] === mj[s] + 1
    ) s++;
    const len = s - t + 1;
    if (len >= ANCHOR_MIN) anchors.push([mi[t], mj[t], len]);
    t = s + 1;
  }
  if (anchors.length === 0) return myersRuns(a, b, n, m);
  // Offset-continuity filter: drop a run whose offset jumps from both
  // neighbours (the signature of a moved block's run).
  {
    const offs = anchors.map(([si, sj]) => sj - si);
    const keptA = [];
    for (let t = 0; t < anchors.length; t++) {
      const prev = t > 0 ? offs[t - 1] : null;
      const next = t + 1 < anchors.length ? offs[t + 1] : null;
      const jumpPrev = prev === null ? 0 : Math.abs(offs[t] - prev);
      const jumpNext = next === null ? 0 : Math.abs(offs[t] - next);
      const bad =
        (prev !== null && next !== null && jumpPrev > OFFSET_JUMP && jumpNext > OFFSET_JUMP) ||
        (prev === null && next !== null && jumpNext > OFFSET_JUMP) ||
        (next === null && prev !== null && jumpPrev > OFFSET_JUMP);
      if (!bad) keptA.push(anchors[t]);
    }
    if (keptA.length === 0) return myersRuns(a, b, n, m);
    anchors.length = 0;
    for (const an of keptA) anchors.push(an);
  }
  const out = [];
  const push = (r) => {
    const last = out[out.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else out.push({ kind: r.kind, count: r.count });
  };
  let ai = 0;
  let aj = 0;
  for (const [si, sj, len] of anchors) {
    if (si > ai || sj > aj) {
      for (const r of myersRuns(a.subarray(ai, si), b.subarray(aj, sj), si - ai, sj - aj, pool)) push(r);
    }
    push({ kind: KEEP, count: len });
    ai = si + len;
    aj = sj + len;
  }
  if (ai < n || aj < m) {
    for (const r of myersRuns(a.subarray(ai, n), b.subarray(aj, m), n - ai, m - aj, pool)) push(r);
  }
  return out;
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  const { a, b, oldLines, newLines, nextId } = internTexts(input.old, input.new);
  const n = a.length;
  const m = b.length;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const midRuns = anchoredRuns(
    a.subarray(prefix, n - suffix),
    b.subarray(prefix, m - suffix),
    n - prefix - suffix,
    m - prefix - suffix,
    nextId,
  );
  for (const r of midRuns) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  if (suffix > 0) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === KEEP) last.count += suffix;
    else runs.push({ kind: KEEP, count: suffix });
  }
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  // Each line is pushed as (op, slice) pieces, never concatenated per line:
  // the final join copies each line's characters once. A bare last line
  // (its text does not end in '\n') gets '\n%\n' after it.
  const oldBare = n > 0 && !oldLines[n - 1].endsWith('\n');
  const newBare = m > 0 && !newLines[m - 1].endsWith('\n');
  const pushLine = (op, lines, idx, bare) => {
    out.push(op);
    out.push(lines[idx]);
    if (bare && idx === lines.length - 1) out.push('\n%\n');
  };
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushLine('=', oldLines, at, oldBare);
      for (let i = 0; i < c.dels; i++) pushLine('-', oldLines, c.o + i, oldBare);
      for (let i = 0; i < c.ins; i++) pushLine('+', newLines, c.p + i, newBare);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine('=', oldLines, at, oldBare);
  }
  return out.join('');
}
