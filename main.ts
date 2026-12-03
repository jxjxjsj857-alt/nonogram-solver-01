// Nonogram solver for make.fun nonogram-solver-01-run-20261202.
//
// Approach (implemented from scratch here):
//   1. Exact line solving: for each row/column, a forward/backward DP over the
//      clue blocks finds every cell all consistent placements agree on.
//   2. Probing: unknown cells are tried both ways (cheapest lines first); a value
//      that contradicts is ruled out, and cells both trials agree on are kept.
//   3. Depth-first search: branch on the most confident cell of the line with
//      the fewest unknowns, trying the placement-majority value first.
//   4. Big puzzles (over 2500 cells) get the same probing search once line
//      solving + probing stall, instead of being left as-is: each DFS node
//      runs a tighter probe (2500 line solves) so more nodes fit the budget.
//   5. Fair-share budgets: the global work cap is divided over the puzzles
//      still to come, so an early puzzle can no longer eat the budget and
//      leave the last puzzle with ~0 work (measured on the practice set:
//      the old first-come cap left the last big puzzle 1 line solve).
// All search state is undone through a trail (cells only ever go from unknown
// to a value, so undo is just resetting trailed cells). Every budget is counted
// in line solves, never the wall clock, and there is no randomness, so two runs
// write byte-identical outputs.
//
// Input:  /input/<id>/puzzle.txt (or $MAKEFUN_INPUT_DIR)
// Output: /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR), '#' filled, '.' empty.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;
const CAP = 1e12; // placement-count saturation for branch ordering

// ---------------------------------------------------------------------------
// Puzzle parsing
// ---------------------------------------------------------------------------

function parsePuzzle(text) {
  const lines = text.split('\n');
  const [width, height] = lines[0].trim().split(/\s+/).map(Number);
  const clue = (line) => {
    const t = (line || '').trim();
    return t === '' || t === '0' ? [] : t.split(/\s+/).map(Number);
  };
  const rows = [];
  const cols = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]));
  return { width, height, rows, cols };
}

function lineClueOf(cells) {
  const out = [];
  let run = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

function sameClue(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Solver
// ---------------------------------------------------------------------------

class Solver {
  constructor(puzzle, probeCap, totalCap) {
    this.W = puzzle.width;
    this.H = puzzle.height;
    this.rows = puzzle.rows;
    this.cols = puzzle.cols;
    this.grid = new Int8Array(this.W * this.H); // 0 unknown, 1 filled, 2 empty
    this.trail = [];
    this.unknownCount = this.W * this.H;
    this.work = 0; // line solves spent
    this.probeCap = probeCap;
    this.totalCap = totalCap;
    this.nodeProbeCap = 8000; // per-node probe allowance inside dfsProbe
    this.over = false;

    const maxL = Math.max(this.W, this.H);
    let maxK = 0;
    for (const c of [...this.rows, ...this.cols]) if (c.length > maxK) maxK = c.length;
    const W1 = maxL + 1;
    this.s = {
      maxL,
      maxK,
      lc: new Int8Array(maxL),
      eb: new Int32Array(maxL + 1),
      fb: new Int32Array(maxL + 1),
      fwd: new Uint8Array((maxK + 1) * W1),
      bwd: new Uint8Array((maxK + 1) * W1),
      cf: new Float64Array((maxK + 1) * W1),
      cb: new Float64Array((maxK + 1) * W1),
      canEmpty: new Uint8Array(maxL),
      fillDiff: new Int32Array(maxL + 1),
      fillDiffF: new Float64Array(maxL + 1),
      fillCnt: new Float64Array(maxL),
      emptyCnt: new Float64Array(maxL),
      out: new Int8Array(maxL),
      rowDirty: new Uint8Array(this.H),
      colDirty: new Uint8Array(this.W),
      rowSlack: new Int32Array(this.H),
      colSlack: new Int32Array(this.W),
    };
    for (let y = 0; y < this.H; y++) {
      let sum = 0;
      for (const b of this.rows[y]) sum += b;
      this.s.rowSlack[y] = this.W - (sum + Math.max(0, this.rows[y].length - 1));
    }
    for (let x = 0; x < this.W; x++) {
      let sum = 0;
      for (const b of this.cols[x]) sum += b;
      this.s.colSlack[x] = this.H - (sum + Math.max(0, this.cols[x].length - 1));
    }
  }

  // -- trail ---------------------------------------------------------------
  mark() {
    return this.trail.length;
  }

  undoTo(m) {
    for (let i = this.trail.length - 1; i >= m; i--) {
      this.grid[this.trail[i]] = UNKNOWN;
      this.unknownCount++;
    }
    this.trail.length = m;
  }

  setCell(i, v) {
    this.grid[i] = v;
    this.trail.push(i);
    this.unknownCount--;
  }

  // -- exact line solve ----------------------------------------------------
  // lc: Int8Array of length L holding the line's cells; clue: block lengths.
  // Writes forced cells into out (UNKNOWN where not forced). Returns false on
  // contradiction.
  solveLine(lc, L, clue, out) {
    const k = clue.length;
    if (k === 0) {
      for (let i = 0; i < L; i++) {
        if (lc[i] === FILLED) return false;
        out[i] = EMPTY;
      }
      return true;
    }
    const S = this.s;
    const eb = S.eb;
    const fb = S.fb;
    eb[0] = 0;
    fb[0] = 0;
    for (let i = 0; i < L; i++) {
      eb[i + 1] = eb[i] + (lc[i] === EMPTY ? 1 : 0);
      fb[i + 1] = fb[i] + (lc[i] === FILLED ? 1 : 0);
    }
    const W1 = L + 1;
    const fwd = S.fwd;
    const bwd = S.bwd;
    for (let i = 0; i <= L; i++) fwd[i] = fb[i] === 0 ? 1 : 0; // fwd[0][i]
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1;
      const prev = (j - 1) * W1;
      fwd[base] = 0; // no blocks fit in an empty prefix when j >= 1
      for (let i = 1; i <= L; i++) {
        let ok = 0;
        if (fwd[base + i - 1] && lc[i - 1] !== FILLED) ok = 1;
        else {
          const s0 = i - len;
          if (s0 >= 0 && eb[i] - eb[s0] === 0) {
            if (j === 1) {
              if (fwd[s0]) ok = 1;
            } else if (s0 >= 1 && lc[s0 - 1] !== FILLED && fwd[prev + s0 - 1]) {
              ok = 1;
            }
          }
        }
        fwd[base + i] = ok;
      }
    }
    if (!fwd[k * W1 + L]) return false;
    for (let i = 0; i <= L; i++) bwd[k * W1 + i] = fb[L] - fb[i] === 0 ? 1 : 0; // bwd[k][i]
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W1;
      const next = (j + 1) * W1;
      bwd[base + L] = 0; // blocks remain but no cells left
      for (let i = L - 1; i >= 0; i--) {
        let ok = 0;
        if (lc[i] !== FILLED && bwd[base + i + 1]) ok = 1;
        else {
          const e = i + len;
          if (e <= L && eb[e] - eb[i] === 0) {
            if (j === k - 1) {
              if (bwd[k * W1 + e]) ok = 1;
            } else if (e < L && lc[e] !== FILLED && bwd[next + e + 1]) {
              ok = 1;
            }
          }
        }
        bwd[base + i] = ok;
      }
    }
    const canEmpty = S.canEmpty;
    for (let c = 0; c < L; c++) {
      if (lc[c] === FILLED) {
        canEmpty[c] = 0;
        continue;
      }
      let e = 0;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * W1 + c] && bwd[j * W1 + c + 1]) {
          e = 1;
          break;
        }
      }
      canEmpty[c] = e;
    }
    const fillDiff = S.fillDiff;
    for (let c = 0; c <= L; c++) fillDiff[c] = 0;
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s0 = 0; s0 + len <= L; s0++) {
        if (eb[s0 + len] - eb[s0] !== 0) continue;
        let left;
        if (j === 0) left = fwd[s0] === 1;
        else left = s0 >= 1 && lc[s0 - 1] !== FILLED && fwd[j * W1 + s0 - 1] === 1;
        if (!left) continue;
        const e = s0 + len;
        let right;
        if (j === k - 1) right = bwd[k * W1 + e] === 1;
        else right = e < L && lc[e] !== FILLED && bwd[(j + 1) * W1 + e + 1] === 1;
        if (!right) continue;
        fillDiff[s0]++;
        fillDiff[e]--;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillDiff[c];
      if (lc[c] !== UNKNOWN) {
        // Safety: a known cell must be consistent with some placement.
        if (lc[c] === FILLED && run === 0) return false;
        if (lc[c] === EMPTY && !canEmpty[c]) return false;
        out[c] = lc[c];
        continue;
      }
      const f = run > 0;
      const e = canEmpty[c] === 1;
      if (!f && !e) return false;
      out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    }
    return true;
  }

  // Counting DP on one line: fillCnt[c]/emptyCnt[c] = number of consistent
  // placements (saturated) with cell c filled / empty. Only used to order
  // branches, so approximate counts are fine.
  countLine(lc, L, clue) {
    const S = this.s;
    const k = clue.length;
    const eb = S.eb;
    const fb = S.fb;
    eb[0] = 0;
    fb[0] = 0;
    for (let i = 0; i < L; i++) {
      eb[i + 1] = eb[i] + (lc[i] === EMPTY ? 1 : 0);
      fb[i + 1] = fb[i] + (lc[i] === FILLED ? 1 : 0);
    }
    const W1 = L + 1;
    const cf = S.cf;
    const cb = S.cb;
    for (let i = 0; i <= L; i++) cf[i] = fb[i] === 0 ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1;
      const prev = (j - 1) * W1;
      cf[base] = 0; // no blocks fit in an empty prefix when j >= 1
      for (let i = 1; i <= L; i++) {
        let v = 0;
        if (lc[i - 1] !== FILLED) v += cf[base + i - 1];
        const s0 = i - len;
        if (s0 >= 0 && eb[i] - eb[s0] === 0) {
          if (j === 1) v += cf[s0];
          else if (s0 >= 1 && lc[s0 - 1] !== FILLED) v += cf[prev + s0 - 1];
        }
        cf[base + i] = v > CAP ? CAP : v;
      }
    }
    for (let i = 0; i <= L; i++) cb[k * W1 + i] = fb[L] - fb[i] === 0 ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W1;
      const next = (j + 1) * W1;
      cb[base + L] = 0; // blocks remain but no cells left
      for (let i = L - 1; i >= 0; i--) {
        let v = 0;
        if (lc[i] !== FILLED) v += cb[base + i + 1];
        const e = i + len;
        if (e <= L && eb[e] - eb[i] === 0) {
          if (j === k - 1) v += cb[k * W1 + e];
          else if (e < L && lc[e] !== FILLED) v += cb[next + e + 1];
        }
        cb[base + i] = v > CAP ? CAP : v;
      }
    }
    const fillCnt = S.fillCnt;
    const emptyCnt = S.emptyCnt;
    const fillDiffF = S.fillDiffF;
    for (let c = 0; c < L; c++) {
      fillCnt[c] = 0;
      let e = 0;
      for (let j = 0; j <= k; j++) {
        const p = cf[j * W1 + c] * cb[j * W1 + c + 1];
        e += p;
        if (e > CAP) e = CAP;
      }
      emptyCnt[c] = e;
    }
    for (let c = 0; c <= L; c++) fillDiffF[c] = 0;
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s0 = 0; s0 + len <= L; s0++) {
        if (eb[s0 + len] - eb[s0] !== 0) continue;
        let left;
        if (j === 0) left = cf[s0];
        else left = s0 >= 1 && lc[s0 - 1] !== FILLED ? cf[j * W1 + s0 - 1] : 0;
        if (!left) continue;
        const e = s0 + len;
        let right;
        if (j === k - 1) right = cb[k * W1 + e];
        else right = e < L && lc[e] !== FILLED ? cb[(j + 1) * W1 + e + 1] : 0;
        if (!right) continue;
        let ways = left * right;
        if (ways > CAP) ways = CAP;
        fillDiffF[s0] += ways;
        fillDiffF[e] -= ways;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillDiffF[c];
      fillCnt[c] = run > CAP ? CAP : run;
    }
  }

  // -- propagation ---------------------------------------------------------
  // Solve one row; returns false on contradiction, else whether it changed.
  solveRow(y) {
    const { W, grid, s } = this;
    const lc = s.lc;
    const out = s.out;
    let unknown = 0;
    const base = y * W;
    for (let x = 0; x < W; x++) {
      lc[x] = grid[base + x];
      if (lc[x] === UNKNOWN) unknown++;
    }
    if (unknown === 0) return true;
    if (++this.work > this.totalCap) {
      this.over = true;
      return false;
    }
    if (!this.solveLine(lc, W, this.rows[y], out)) return false;
    for (let x = 0; x < W; x++) {
      if (out[x] !== lc[x]) {
        this.setCell(base + x, out[x]);
        s.colDirty[x] = 1;
      }
    }
    return true;
  }

  solveCol(x) {
    const { W, H, grid, s } = this;
    const lc = s.lc;
    const out = s.out;
    let unknown = 0;
    for (let y = 0; y < H; y++) {
      lc[y] = grid[y * W + x];
      if (lc[y] === UNKNOWN) unknown++;
    }
    if (unknown === 0) return true;
    if (++this.work > this.totalCap) {
      this.over = true;
      return false;
    }
    if (!this.solveLine(lc, H, this.cols[x], out)) return false;
    for (let y = 0; y < H; y++) {
      if (out[y] !== lc[y]) {
        this.setCell(y * W + x, out[y]);
        s.rowDirty[y] = 1;
      }
    }
    return true;
  }

  // Propagate to a fixed point from the given dirty lines.
  // Returns 'solved' | 'stuck' | 'contradiction' | 'over'.
  propagate(initRows, initCols) {
    const { H, W, s } = this;
    s.rowDirty.fill(0);
    s.colDirty.fill(0);
    for (const y of initRows) s.rowDirty[y] = 1;
    for (const x of initCols) s.colDirty[x] = 1;
    for (;;) {
      let changed = false;
      for (let y = 0; y < H; y++) {
        if (!s.rowDirty[y]) continue;
        s.rowDirty[y] = 0;
        const before = this.trail.length;
        if (!this.solveRow(y)) return this.over ? 'over' : 'contradiction';
        if (this.trail.length !== before) changed = true;
      }
      for (let x = 0; x < W; x++) {
        if (!s.colDirty[x]) continue;
        s.colDirty[x] = 0;
        const before = this.trail.length;
        if (!this.solveCol(x)) return this.over ? 'over' : 'contradiction';
        if (this.trail.length !== before) changed = true;
      }
      if (!changed) break;
    }
    if (this.unknownCount === 0) return this.verify() ? 'solved' : 'contradiction';
    return 'stuck';
  }

  verify() {
    const { W, H, grid } = this;
    const cells = new Int8Array(Math.max(W, H));
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) cells[x] = grid[y * W + x];
      if (!sameClue(lineClueOf(cells.subarray(0, W)), this.rows[y])) return false;
    }
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) cells[y] = grid[y * W + x];
      if (!sameClue(lineClueOf(cells.subarray(0, H)), this.cols[x])) return false;
    }
    return true;
  }

  // -- probing -------------------------------------------------------------
  // Snapshot the cells a trial set (relative to trail mark m): {cells, values}.
  snapshot(m) {
    const cells = this.trail.slice(m);
    const values = new Int8Array(cells.length);
    for (let i = 0; i < cells.length; i++) values[i] = this.grid[cells[i]];
    return { cells, values };
  }

  applySnapshot(snap) {
    for (let i = 0; i < snap.cells.length; i++) this.setCell(snap.cells[i], snap.values[i]);
  }

  probe() {
    const { W, H, s } = this;
    for (let pass = 0; pass < 40; pass++) {
      if (this.work > this.probeCap) return 'over';
      // Candidate cells, tightest lines first (deterministic sort by
      // (row slack + column slack, cell index)).
      const idx = [];
      for (let i = 0; i < W * H; i++) if (this.grid[i] === UNKNOWN) idx.push(i);
      idx.sort((a, b) => {
        const ka = s.rowSlack[((a / W) | 0)] + s.colSlack[a % W];
        const kb = s.rowSlack[((b / W) | 0)] + s.colSlack[b % W];
        return ka !== kb ? ka - kb : a - b;
      });
      let changed = false;
      for (const cell of idx) {
        if (this.grid[cell] !== UNKNOWN) continue;
        if (this.work > this.probeCap) return 'over';
        const y = (cell / W) | 0;
        const x = cell % W;
        // Trial A: filled.
        const mA = this.mark();
        this.setCell(cell, FILLED);
        const stA = this.propagate([y], [x]);
        if (stA === 'solved') return 'solved';
        if (stA === 'over') {
          this.undoTo(mA);
          return 'over';
        }
        const snapA = stA === 'contradiction' ? null : this.snapshot(mA);
        this.undoTo(mA);
        // Trial B: empty.
        const mB = this.mark();
        this.setCell(cell, EMPTY);
        const stB = this.propagate([y], [x]);
        if (stB === 'solved') return 'solved';
        if (stB === 'over') {
          this.undoTo(mB);
          return 'over';
        }
        if (stA === 'contradiction' && stB === 'contradiction') return 'contradiction';
        if (stA === 'contradiction') {
          changed = true; // keep trial B's grid
          continue;
        }
        if (stB === 'contradiction') {
          this.undoTo(mB);
          this.applySnapshot(snapA);
          changed = true;
          continue;
        }
        // Both stuck: keep cells both trials agree on.
        const snapB = this.snapshot(mB);
        this.undoTo(mB);
        const inA = new Map();
        for (let i = 0; i < snapA.cells.length; i++) inA.set(snapA.cells[i], snapA.values[i]);
        const agreedCells = [];
        const agreedRows = [];
        const agreedCols = [];
        for (let i = 0; i < snapB.cells.length; i++) {
          const c = snapB.cells[i];
          if (inA.get(c) === snapB.values[i]) {
            agreedCells.push(c);
            agreedRows.push((c / W) | 0);
            agreedCols.push(c % W);
          }
        }
        if (agreedCells.length > 0) {
          for (const c of agreedCells) this.setCell(c, inA.get(c));
          // (cells were undone, so grid[c] is UNKNOWN; set from the map)
          const st = this.propagate(agreedRows, agreedCols);
          if (st === 'solved') return 'solved';
          if (st === 'over') return 'over';
          if (st === 'contradiction') return 'contradiction';
          changed = true;
        }
      }
      if (!changed) return 'stuck';
    }
    return 'stuck';
  }

  // -- depth-first search ----------------------------------------------------
  // DFS with probing at every node: after each guess, a bounded cell-probe
  // runs before recursing, so a guess that only cascades jointly with the
  // probe's deductions is still found. The node's probe is capped in work
  // (tightest cells first, so the most valuable deductions come first).
  // Returns 1 solved, 0 failed, -1 over budget.
  dfsProbe(depth) {
    if (this.unknownCount === 0) return this.verify() ? 1 : 0;
    if (depth > 200) return 0;
    const branch = this.pickBranch();
    if (!branch) return this.unknownCount === 0 && this.verify() ? 1 : 0;
    const y = (branch.cell / this.W) | 0;
    const x = branch.cell % this.W;
    const order = branch.first === FILLED ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of order) {
      const m = this.mark();
      this.setCell(branch.cell, v);
      const st = this.propagate([y], [x]);
      if (st === 'solved') return 1;
      if (st === 'over') {
        this.undoTo(m);
        return -1;
      }
      if (st === 'contradiction') {
        this.undoTo(m);
        continue;
      }
      // Bounded probe at this node (cap in work, tightest cells first).
      const savedProbeCap = this.probeCap;
      this.probeCap = Math.min(this.totalCap, this.work + this.nodeProbeCap);
      const st2 = this.probe();
      this.probeCap = savedProbeCap;
      if (st2 === 'solved') return 1;
      if (st2 === 'over' && this.over) {
        this.undoTo(m);
        return -1;
      }
      if (st2 === 'contradiction') {
        this.undoTo(m);
        continue;
      }
      const r = this.dfsProbe(depth + 1);
      if (r !== 0) {
        if (r < 0) this.undoTo(m);
        return r;
      }
      this.undoTo(m);
    }
    return 0;
  }

  pickBranch() {
    const { W, H, grid, s } = this;
    let bestKind = -1; // 0 row, 1 col
    let bestIdx = -1;
    let bestCount = Infinity;
    for (let y = 0; y < H; y++) {
      let n = 0;
      for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
      if (n > 0 && n < bestCount) {
        bestCount = n;
        bestKind = 0;
        bestIdx = y;
      }
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
      if (n > 0 && n < bestCount) {
        bestCount = n;
        bestKind = 1;
        bestIdx = x;
      }
    }
    if (bestKind < 0) return null;
    const lc = s.lc;
    let L;
    let clue;
    if (bestKind === 0) {
      L = W;
      clue = this.rows[bestIdx];
      for (let x = 0; x < W; x++) lc[x] = grid[bestIdx * W + x];
    } else {
      L = H;
      clue = this.cols[bestIdx];
      for (let y = 0; y < H; y++) lc[y] = grid[y * W + bestIdx];
    }
    this.countLine(lc, L, clue);
    let bestCell = -1;
    let bestConf = -1;
    let bestVal = FILLED;
    for (let i = 0; i < L; i++) {
      if (lc[i] !== UNKNOWN) continue;
      const f = s.fillCnt[i];
      const e = s.emptyCnt[i];
      const tot = f + e;
      if (tot === 0) continue;
      const conf = Math.max(f, e) / tot;
      if (conf > bestConf) {
        bestConf = conf;
        bestCell = bestKind === 0 ? bestIdx * W + i : i * W + bestIdx;
        bestVal = f >= e ? FILLED : EMPTY;
      }
    }
    if (bestCell < 0) return null;
    return { cell: bestCell, first: bestVal };
  }

  // Returns 1 solved, 0 failed, -1 over budget.
  dfs() {
    const branch = this.pickBranch();
    if (!branch) return this.unknownCount === 0 && this.verify() ? 1 : 0;
    const y = (branch.cell / this.W) | 0;
    const x = branch.cell % this.W;
    const order = branch.first === FILLED ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of order) {
      const m = this.mark();
      this.setCell(branch.cell, v);
      const st = this.propagate([y], [x]);
      if (st === 'solved') return 1;
      if (st === 'over') {
        this.undoTo(m);
        return -1;
      }
      if (st === 'stuck') {
        const r = this.dfs();
        if (r !== 0) {
          if (r < 0) this.undoTo(m);
          return r;
        }
      }
      this.undoTo(m);
    }
    return 0;
  }

  // -- driver ---------------------------------------------------------------
  solve() {
    const allRows = Array.from({ length: this.H }, (_, i) => i);
    const allCols = Array.from({ length: this.W }, (_, i) => i);
    let st = this.propagate(allRows, allCols);
    if (st === 'solved') return true;
    if (st === 'over' || st === 'contradiction') return false;
    st = this.probe();
    if (st === 'solved') return true;
    if (st === 'over' || st === 'contradiction') return false;
    // Depth-first search only pays off when probing nearly cracked the puzzle
    // (it leaves a handful of unknowns then). With thousands left, plain
    // cell-by-cell search is hopeless, so medium puzzles get the probing
    // search instead. Big puzzles used to be left as-is here; they now get
    // the probing search too, on whatever of their fair share is left after
    // probing (measured: probe stalls on the 60-70 puzzles with ~4000
    // unknowns, and cell search does not crack them inside the budget either
    // — but the search is the only move that can, and it costs nothing on
    // puzzles the probe already solved).
    if (this.unknownCount <= 200) return this.dfs() === 1;
    if (this.W * this.H <= 2500) return this.dfsProbe(0) === 1;
    this.nodeProbeCap = 2500;
    // Bound the search: at most 25,000 further line solves on a big puzzle.
    // Cell search did not crack any practice 60-70 puzzle inside a much
    // larger allowance, so a big allowance only buys wall time: the whole
    // set ran 20.5 s at the full budget on this machine, and the server's
    // sandbox can be slower, while a run past the 60 s wall earns nothing.
    this.totalCap = Math.min(this.totalCap, this.work + 25000);
    return this.dfsProbe(0) === 1;
  }

  gridText() {
    const { W, H, grid } = this;
    const lines = [];
    for (let y = 0; y < H; y++) {
      let row = '';
      for (let x = 0; x < W; x++) row += grid[y * W + x] === FILLED ? '#' : '.';
      lines.push(row);
    }
    return lines.join('\n') + '\n';
  }
}

// ---------------------------------------------------------------------------
// Main: solve every instance in one run.
// ---------------------------------------------------------------------------

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(INPUT).sort();
let totalWork = 0;
const GLOBAL_WORK_CAP = 550000;
for (let n = 0; n < ids.length; n++) {
  const id = ids[n];
  const puzzle = parsePuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
  const cells = puzzle.width * puzzle.height;
  // Budgets in line solves, scaled by puzzle size. The global cap is a hard
  // bound: a puzzle never gets more than what is left of it, so the whole set
  // stays inside the wall no matter how hard a fresh draw is.
  // Fair share: the remaining cap is divided over the puzzles still to come,
  // so an early puzzle cannot eat the budget and starve a later one.
  // Small/medium puzzles get a generous probe budget (they are the ones this
  // solver cracks) plus room for the probing search; big ones get enough
  // probe to reach its fixpoint plus a bounded search allowance.
  const remaining = GLOBAL_WORK_CAP - totalWork;
  const fairCap = Math.max(0, Math.floor(remaining / (ids.length - n)));
  const probeCap = Math.min((cells <= 2500 ? 60 : 35) * cells, fairCap);
  const totalCap = Math.min(
    probeCap + (cells <= 2500 ? 200000 : 60000),
    fairCap,
  );
  const solver = new Solver(puzzle, probeCap, totalCap);
  solver.solve();
  totalWork += solver.work;
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), solver.gridText());
}
