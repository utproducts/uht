-- Season benchmark months used to be computed live, so a team withdrawing
-- in December subtracted from the October tile it had been counted in all
-- month (Champaign Chiefs, 2026-12-01). Chad wants closed months frozen:
-- once a month ends, its registered count never changes. The season
-- comparison endpoint freezes a month lazily on the first request after it
-- ends; the current month stays live. Adjusting a closed month by hand now
-- means updating this table, not backdating registrations.
CREATE TABLE IF NOT EXISTS season_month_freeze (
  season TEXT NOT NULL,
  month INTEGER NOT NULL,
  frozen INTEGER NOT NULL,
  frozen_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (season, month)
);
