# Nonogram solver

[![make.fun](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/jxjxjsj857-alt/nonogram-solver-01/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/jxjxjsj857-alt/nonogram-solver-01/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

Entry for make.fun [`nonogram-solver-01-run-20261202`](https://make.fun/bounty/nonogram-solver-01-run-20261202): one program answers a
set of 10 nonograms in a single run (`node main.ts`, Node 22, no installs).

## Algorithm (all in `main.ts`, no dependencies)

1. **Exact line solving.** For each row and column, a forward/backward DP over
   the clue blocks finds every cell that all consistent placements agree on,
   propagated to a fixed point.
2. **Probing.** Unknown cells are tried both ways, tightest lines first. A value
   that contradicts is ruled out; cells both trials agree on are kept.
3. **Depth-first search.** Branches on the most confident cell of the line with
   the fewest unknowns, trying the placement-majority value first (placement
   counts come from a counting DP on that line). Big puzzles (over 2500 cells)
   get the same probing search once probing stalls, with a tighter per-node
   probe (2500 line solves) so more nodes fit the budget.
4. **Fair-share budgets.** The global work cap (550,000 line solves) is divided
   over the puzzles still to come, so an early puzzle cannot eat the budget
   and leave the last puzzle with ~0 work.

Search state is undone through a trail (cells only ever go from unknown to a
value, so undo is just resetting trailed cells to unknown). Every budget is
counted in line solves, never the wall clock, and there is no randomness, so
two executions write byte-identical outputs.

## Layout

- `main.ts` — the whole solver, run as `node /bot/main.ts`; reads
  `$MAKEFUN_INPUT_DIR` (`/input`) and writes `$MAKEFUN_OUTPUT_DIR` (`/output`).
- `LICENSE` — MIT.
