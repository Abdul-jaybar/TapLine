// Leaderboard maths. Everyone in a game's room shares a small score; each browser ranks them itself.

/** GEMI-NFL-2611151800-KC-ATL-M-KC belongs to game NFL-2611151800-KC-ATL. */
export const inGame = (symbol, gameId) => symbol.startsWith(`GEMI-${gameId}-`);

/**
 * This account's result on one game, from its settled squares.
 * Squares closed by hand count towards profit but not the hit rate, as on the summary page.
 */
export function scoreFor(positions, gameId) {
  let pnl = 0, hits = 0, decided = 0;
  for (const p of positions) {
    if (p.status === "open" || !inGame(p.symbol, gameId)) continue;
    pnl += p.pnl ?? 0;
    if (p.status === "won") hits++;
    if (p.status !== "closed") decided++;
  }
  return { pnl: Math.round(pnl * 100) / 100, hits, decided };
}

/** A score from someone else's browser: keep it only if it could be real. */
export function readScore(s) {
  if (!s || typeof s !== "object") return null;
  const { pnl, hits, decided } = s;
  if (!Number.isFinite(pnl) || Math.abs(pnl) > 1_000_000) return null;
  if (!Number.isInteger(hits) || !Number.isInteger(decided) || hits < 0 || decided < hits || decided > 100_000) return null;
  return { pnl: Math.round(pnl * 100) / 100, hits, decided };
}

/** Too few squares and a hit rate is just luck. */
export const MIN_FOR_RATE = 5;

/** Best first. `by` is "pnl" or "rate"; people without enough squares for a rate go last. */
export function rank(people, by) {
  const rate = (p) => (p.score.decided >= MIN_FOR_RATE ? p.score.hits / p.score.decided : -1);
  const value = by === "rate" ? rate : (p) => p.score.pnl;
  const rows = people
    .filter((p) => p.score && p.score.decided > 0)
    .sort((a, b) => value(b) - value(a) || b.score.pnl - a.score.pnl || b.score.hits - a.score.hits || a.name.localeCompare(b.name));
  let place = 0;
  return rows.map((p, i) => {
    if (i === 0 || value(p) !== value(rows[i - 1])) place = i + 1; // ties share a place
    return { ...p, place, rate: rate(p) < 0 ? null : rate(p) };
  });
}
