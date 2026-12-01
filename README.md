# Nonogram solver

Entry for make.fun `nonogram-solver-01-run-20261202`: one program answers a
set of 10 nonograms in a single run (`node main.ts`, Node 22, no installs).

## Algorithm (all in `main.ts`, no dependencies)

1. **Exact line solving.** For each row and column, a forward/backward DP over
   the clue blocks finds every cell that all consistent placements agree on,
   propagated to a fixed point.
2. **Probing.** Unknown cells are tried both ways, tightest lines first. A value
   that contradicts is ruled out; cells both trials agree on are kept.
3. **Depth-first search.** Branches on the most confident cell of the line with
   the fewest unknowns, trying the placement-majority value first (placement
   counts come from a counting DP on that line).

Search state is undone through a trail (cells only ever go from unknown to a
value, so undo is just resetting trailed cells to unknown). Every budget is
counted in line solves, never the wall clock, and there is no randomness, so
two executions write byte-identical outputs.

## Layout

- `main.ts` — the whole solver, run as `node /bot/main.ts`; reads
  `$MAKEFUN_INPUT_DIR` (`/input`) and writes `$MAKEFUN_OUTPUT_DIR` (`/output`).
- `LICENSE` — MIT.
