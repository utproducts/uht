-- Time the player gets out of the box, shown on scoresheets.
-- Auto-computed from game_time + penalty_minutes on insert (clock counts
-- down); editable by the scorekeeper when a goal releases the player early.
ALTER TABLE game_events ADD COLUMN penalty_end_time TEXT;
