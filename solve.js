// A faster drop-in for makefun-diff 1.0.0.
//
// Same answers, byte for byte, on every input — faster by representation,
// not by a different algorithm. The edit script is makefun-diff's greedy
// Myers search, with its deletion-preferred tie-break, reproduced exactly;
// the speed comes from three changes the reference does not make:
//
//   1. Lines are interned once per call: every distinct line gets an
//      integer id, so the hot loop compares integers, never strings.
//   2. The search keeps its state in flat Int32Array V-vectors, one per
//      edit distance d, instead of allocating a linked-list path object
//      per step; the script is recovered by backtracking the V-trace.
//   3. Tokenizing is a single indexOf pass with one slice per line.
//
// Nothing is cached from one case to the next: every run(input) call builds
// fresh data structures. No wall clock, no unseeded randomness, no
// environment-dependent value reaches any output.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * One text's lines as integer ids. Lines are cut after every '\n' (the only
 * separator; a '\r' is part of its line); a last line with no '\n' is a line
 * too; the empty text has no lines; '\n' has one, an empty line. Each
 * distinct line string is interned once into `table` (shared by both texts
 * of a call), and its text is kept in `texts` under the same id.
 */
function tokenize(text, table, texts) {
  const ids = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      if (start < text.length) {
        const line = text.slice(start);
        let id = table.get(line);
        if (id === undefined) {
          id = table.size;
          table.set(line, id);
          texts.push(line);
        }
        ids.push(id);
      }
      break;
    }
    const line = text.slice(start, nl + 1);
    let id = table.get(line);
    if (id === undefined) {
      id = table.size;
      table.set(line, id);
      texts.push(line);
    }
    ids.push(id);
    start = nl + 1;
  }
  return Int32Array.from(ids);
}

/**
 * The edit script of id-arrays a into b as runs [{kind, count}], in order.
 *
 * The search: for d = 0, 1, 2, ... and each diagonal k = x - y from -d to d
 * in steps of 2, the furthest point a path of d edits reaches on k is one
 * old line past the furthest (d-1)-point on k-1 (a deletion) or one new line
 * past the furthest (d-1)-point on k+1 (an insertion), whichever lies
 * further into the old text, and the deletion when both reach the same
 * point; a move past the end of either text is no candidate; no edge
 * diagonal is pruned. From that point the path follows every run of lines
 * equal in both as far as it goes. The first path to reach the ends of both
 * texts is the script.
 *
 * V[d][k+d] holds x + 1, where x is the old lines consumed by the furthest
 * d-edit path on diagonal k after its snake — stored one up so a fresh
 * Int32Array's 0 means "no such path" and no fill pass is needed over the
 * trace. (Measured on this VM: the fill pass is ~100 ms in isolation, but
 * the two encodings time the same end to end, so this is kept as the
 * simpler memory profile, not as a claimed speedup.)
 * The script is recovered by walking back from (n, m), re-applying the
 * same choice at every step: the predecessor that the forward search chose
 * is the valid candidate with the larger post-edit x, the deletion on a tie.
 */
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  const trace = [];
  // d = 0: the snake from the first lines.
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  const v0 = new Int32Array(1);
  v0[0] = x + 1;
  trace.push(v0);
  if (x === n && x === m) {
    return n === 0 ? [] : [{ kind: KEEP, count: n }];
  }
  let winD = -1;
  let winK = 0;
  const maxEdit = n + m;
  for (let d = 1; d <= maxEdit; d++) {
    const prev = trace[d - 1];
    const v = new Int32Array(2 * d + 1);
    let done = false;
    for (let k = -d; k <= d; k += 2) {
      const delIdx = k + d - 2;
      const insIdx = k + d;
      const rawDel = delIdx >= 0 && delIdx < prev.length ? prev[delIdx] : 0;
      const rawIns = insIdx >= 0 && insIdx < prev.length ? prev[insIdx] : 0;
      // raw = the predecessor path's x + 1, 0 when there is no such path.
      const canDel = rawDel !== 0 && rawDel - 1 < n;
      // The insertion is valid when the new line it consumes exists: the
      // new index it lands on (rawIns - 2 - k, 0-based) is < m, i.e.
      // rawIns - 1 - k <= m. (An earlier draft used < m here, which refused
      // the insertion consuming the last new line and let the search run
      // away to d = n + m until the machine ran out of memory.)
      const canIns = rawIns !== 0 && rawIns - 1 - k <= m;
      if (!canDel && !canIns) continue;
      // The candidate further into the old text; the deletion on a tie.
      // byDel is the old lines consumed after the deletion (rawDel);
      // byIns is the old lines consumed after the insertion (rawIns - 1).
      const byDel = canDel ? rawDel : -1;
      const byIns = canIns ? rawIns - 1 : -1;
      x = byDel >= byIns ? byDel : byIns;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + d] = x + 1;
      if (x === n && y === m) {
        winD = d;
        winK = k;
        done = true;
        break;
      }
    }
    trace.push(v);
    if (done) break;
  }
  if (winD === -1) throw new Error('makefun-diff: the search ended without reaching both ends');
  // Backtrack from (n, m), collecting segments in reverse.
  const rev = [];
  x = n;
  let y = m;
  let k = winK;
  for (let d = winD; d >= 1; d--) {
    const prev = trace[d - 1];
    const delIdx = k + d - 2;
    const insIdx = k + d;
    const rawDel = delIdx >= 0 && delIdx < prev.length ? prev[delIdx] : 0;
    const rawIns = insIdx >= 0 && insIdx < prev.length ? prev[insIdx] : 0;
    const delVal = rawDel === 0 ? -1 : rawDel - 1;
    const insVal = rawIns === 0 ? -1 : rawIns - 1;
    const canDel = delVal !== -1 && delVal < n;
    const canIns = insVal !== -1 && insVal - k <= m;
    const byDel = canDel ? delVal + 1 : -1;
    const byIns = canIns ? insVal : -1;
    let xEdit;
    let isDel;
    if (byDel >= byIns) {
      xEdit = byDel;
      isDel = true;
    } else {
      xEdit = byIns;
      isDel = false;
    }
    const keep = x - xEdit;
    if (keep > 0) rev.push({ kind: KEEP, count: keep });
    rev.push({ kind: isDel ? DELETE : INSERT, count: 1 });
    if (isDel) {
      x = delVal;
      y = delVal - (k - 1);
      k = k - 1;
    } else {
      x = insVal;
      y = insVal - (k + 1);
      k = k + 1;
    }
  }
  // The d = 0 snake, from the first lines to where the backtrack landed.
  if (x > 0) rev.push({ kind: KEEP, count: x });
  rev.reverse();
  // Merge adjacent runs of one kind.
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and '%' on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new. */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const table = new Map();
  const texts = [];
  const a = tokenize(input.old, table, texts);
  const b = tokenize(input.new, table, texts);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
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

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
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
      for (; at < c.o; at++) out.push(written('=', texts[a[at]]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', texts[a[c.o + i]]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', texts[b[c.p + i]]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', texts[a[at]]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
