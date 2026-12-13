/*
  Pool standings with real tiebreakers, and bracket auto-advancement.

  Tiebreaker order (applied within a pool, standard USA Hockey-style — the
  exact sequence is intentionally in ONE place so it can be adjusted):
    1. Points (2 for a win, 1 for a tie)
    2. Head-to-head points, only when exactly two teams are tied
    3. Most wins
    4. Goal differential
    5. Fewest goals against
    6. Most goals for
    7. Still tied -> alphabetical, flagged 'unresolved' so admins see it

  Bracket auto-advancement fills a bracket game's empty team slots from:
    - "Nth Place <pool>" placeholders (CSV upload style, e.g. "1st Place Blue",
      "2nd Place Pool A") once every pool game in that pool is final
    - "Winner Game N" / "Loser Game N" placeholders once game N is final
  It only fills slots whose team id is NULL, so re-running is always safe;
  with force=true it re-resolves slots on games that haven't started yet
  (covers score corrections that change seeding).
*/

const TEAM_NAME_SQL = `COALESCE(t.schedule_name, CASE WHEN t.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = t.organization_id), t.name) || ' (' || TRIM(SUBSTR(t.head_coach_name, INSTR(t.head_coach_name, ' '))) || ')' ELSE t.name END)`;

export interface StandingRow {
  event_division_id: string;
  age_group: string;
  division_level: string | null;
  pool_name: string | null;
  team_id: string;
  team_name: string;
  team_state?: string | null;
  team_logo: string | null;
  games_played: number;
  wins: number;
  losses: number;
  ties: number;
  goals_for: number;
  goals_against: number;
  points: number;
  goal_differential: number;
  // Tiebreak-only differential: each game contributes at most +/-5
  // (Chad 10/15: "in the event of a tie, the goal differential is capped at 5")
  capped_diff?: number;
  pims: number;
  rank: number;
  tiebreaker: string | null;
}

interface PoolGame {
  id: string;
  event_division_id: string;
  pool_name: string | null;
  home_team_id: string | null;
  away_team_id: string | null;
  home_score: number;
  away_score: number;
  status: string;
  game_number: number | null;
}

interface TeamMeta { team_id: string; team_name: string; team_logo: string | null; team_state: string | null }

function poolKey(divId: string, pool: string | null): string {
  return `${divId}|${(pool || '').trim().toLowerCase()}`;
}

export async function computeStandings(
  db: D1Database,
  eventId: string,
  divisionId?: string
): Promise<{ standings: StandingRow[]; poolComplete: Map<string, boolean> }> {
  let gq = `
    SELECT g.id, g.event_division_id, g.pool_name, g.home_team_id, g.away_team_id,
           g.home_placeholder, g.away_placeholder,
           g.home_score, g.away_score, g.status, g.game_number
    FROM games g WHERE g.event_id = ? AND g.game_type = 'pool'
      AND COALESCE(g.counts_toward_standings, 1) = 1`;
  const params: string[] = [eventId];
  if (divisionId) { gq += ' AND g.event_division_id = ?'; params.push(divisionId); }
  const games = ((await db.prepare(gq).bind(...params).all<PoolGame>()).results || []);

  // Team metadata for every team that appears in a pool game
  const teamIds = Array.from(new Set(games.flatMap(g => [g.home_team_id, g.away_team_id]).filter(Boolean))) as string[];
  const meta = new Map<string, TeamMeta>();
  for (let i = 0; i < teamIds.length; i += 50) {
    const chunk = teamIds.slice(i, i + 50);
    const rows = await db.prepare(
      `SELECT t.id as team_id, ${TEAM_NAME_SQL} as team_name, t.logo_url as team_logo, t.state as team_state FROM teams t WHERE t.id IN (${chunk.map(() => '?').join(',')})`
    ).bind(...chunk).all<TeamMeta>();
    for (const r of (rows.results || [])) meta.set(r.team_id, r);
  }

  const divMeta = new Map<string, { age_group: string; division_level: string | null }>();
  const divIds = Array.from(new Set(games.map(g => g.event_division_id)));
  for (const d of divIds) {
    const row = await db.prepare('SELECT age_group, division_level FROM event_divisions WHERE id = ?').bind(d).first<any>();
    if (row) divMeta.set(d, row);
  }

  // Penalty minutes per (game, team) from the scoring feed
  const pimMap = new Map<string, number>();
  const finalGameIds = games.filter(g => g.status === 'final').map(g => g.id);
  for (let i = 0; i < finalGameIds.length; i += 50) {
    const chunk = finalGameIds.slice(i, i + 50);
    const rows = await db.prepare(
      `SELECT game_id, team_id, SUM(COALESCE(penalty_minutes, 2)) as pim
       FROM game_events WHERE event_type = 'penalty' AND team_id IS NOT NULL
       AND game_id IN (${chunk.map(() => '?').join(',')}) GROUP BY game_id, team_id`
    ).bind(...chunk).all<any>();
    for (const r of (rows.results || [])) pimMap.set(`${r.game_id}|${r.team_id}`, r.pim || 0);
  }

  // Accumulate stats per (division, pool, team) from FINAL games only;
  // scheduled games still register the team so pre-tournament standings show 0s.
  const buckets = new Map<string, Map<string, StandingRow>>();
  const finalsByBucket = new Map<string, PoolGame[]>();
  const poolComplete = new Map<string, boolean>();

  for (const g of games) {
    const key = poolKey(g.event_division_id, g.pool_name);
    if (!buckets.has(key)) buckets.set(key, new Map());
    if (!finalsByBucket.has(key)) finalsByBucket.set(key, []);
    if (!poolComplete.has(key)) poolComplete.set(key, true);
    if (g.status !== 'final') poolComplete.set(key, false);

    for (const side of ['home', 'away'] as const) {
      const tid = side === 'home' ? g.home_team_id : g.away_team_id;
      if (!tid) {
        poolComplete.set(key, false);
        // Unlinked filler name ("Battle Creek Kernels"): show it in the
        // standings with a 0-0 record so the division never looks half empty.
        // Bracket seeds ("1st Blue") stay hidden - they are slots, not teams.
        const ph = String((side === 'home' ? (g as any).home_placeholder : (g as any).away_placeholder) || '').trim();
        if (ph && !/^\s*\d+\s*(st|nd|rd|th)\b/i.test(ph) && !/winner|loser|place|tbd/i.test(ph)) {
          const bucket = buckets.get(key)!;
          const phKey = 'ph:' + ph.toLowerCase();
          if (!bucket.has(phKey)) {
            const dm = divMeta.get(g.event_division_id);
            bucket.set(phKey, {
              event_division_id: g.event_division_id,
              age_group: dm?.age_group || '',
              division_level: dm?.division_level || null,
              pool_name: g.pool_name,
              team_id: phKey,
              team_name: ph,
              team_logo: null,
              games_played: 0, wins: 0, losses: 0, ties: 0,
              goals_for: 0, goals_against: 0, points: 0, goal_differential: 0, capped_diff: 0,
              pims: 0, rank: 0, tiebreaker: null,
            });
          }
        }
        continue;
      }
      const bucket = buckets.get(key)!;
      if (!bucket.has(tid)) {
        const m = meta.get(tid);
        const dm = divMeta.get(g.event_division_id);
        bucket.set(tid, {
          event_division_id: g.event_division_id,
          age_group: dm?.age_group || '',
          division_level: dm?.division_level || null,
          pool_name: g.pool_name,
          team_id: tid,
          team_name: m?.team_name || 'Unknown Team',
          team_state: m?.team_state || null,
          team_logo: m?.team_logo || null,
          games_played: 0, wins: 0, losses: 0, ties: 0,
          goals_for: 0, goals_against: 0, points: 0, goal_differential: 0, capped_diff: 0,
          pims: 0, rank: 0, tiebreaker: null,
        });
      }
    }

    if (g.status === 'final' && g.home_team_id && g.away_team_id) {
      finalsByBucket.get(key)!.push(g);
      const bucket = buckets.get(key)!;
      const home = bucket.get(g.home_team_id)!;
      const away = bucket.get(g.away_team_id)!;
      home.pims += pimMap.get(`${g.id}|${g.home_team_id}`) || 0;
      away.pims += pimMap.get(`${g.id}|${g.away_team_id}`) || 0;
      home.games_played++; away.games_played++;
      home.goals_for += g.home_score; home.goals_against += g.away_score;
      away.goals_for += g.away_score; away.goals_against += g.home_score;
      const cappedMargin = Math.max(-5, Math.min(5, g.home_score - g.away_score));
      home.capped_diff = (home.capped_diff || 0) + cappedMargin;
      away.capped_diff = (away.capped_diff || 0) - cappedMargin;
      if (g.home_score > g.away_score) { home.wins++; away.losses++; }
      else if (g.home_score < g.away_score) { away.wins++; home.losses++; }
      else { home.ties++; away.ties++; }
    }
  }

  // Divisions with approved registrations but NO pool games yet still get
  // 0-0 standings rows, so Johnny can set Blue/Grey pools BEFORE the
  // schedule upload and the upload checks already know every team's pool.
  try {
    let rq = `SELECT er.event_division_id as div_id, er.team_id FROM event_registrations er
      WHERE er.event_id = ? AND er.status = 'approved' AND er.team_id IS NOT NULL AND er.event_division_id IS NOT NULL`;
    const rparams: string[] = [eventId];
    if (divisionId) { rq += ' AND er.event_division_id = ?'; rparams.push(divisionId); }
    const regs = ((await db.prepare(rq).bind(...rparams).all<any>()).results || []) as any[];
    const divsWithGames = new Set(games.map(g => g.event_division_id));
    // A registration division that duplicates a games division BY LABEL
    // (two "Squirt B/C" rows with different ids) must not seed a second
    // standings card - the games division is the real one
    const norm = (a: any, _l: any) => String(a || '').toLowerCase().replace(/\s+/g, '').replace(/\(.*\)/g, '');
    const gameDivLabels = new Set<string>();
    for (const d of divsWithGames) {
      let dm = divMeta.get(d as string);
      if (!dm) {
        const row = await db.prepare('SELECT age_group, division_level FROM event_divisions WHERE id = ?').bind(d).first<any>();
        if (row) { divMeta.set(d as string, row); dm = row; }
      }
      if (dm) gameDivLabels.add(norm(dm.age_group, dm.division_level));
    }
    const regDivOk = new Map<string, boolean>();
    for (const r of regs) {
      if (regDivOk.has(r.div_id)) continue;
      if (divsWithGames.has(r.div_id)) { regDivOk.set(r.div_id, false); continue; }
      let dm = divMeta.get(r.div_id);
      if (!dm) {
        const row = await db.prepare('SELECT age_group, division_level FROM event_divisions WHERE id = ?').bind(r.div_id).first<any>();
        if (row) { divMeta.set(r.div_id, row); dm = row; }
      }
      regDivOk.set(r.div_id, !(dm && gameDivLabels.has(norm(dm.age_group, dm.division_level))));
    }
    const regOnly = regs.filter(r => regDivOk.get(r.div_id));
    const regTeamIds = Array.from(new Set(regOnly.map(r => r.team_id))).filter(t => !meta.has(t)) as string[];
    for (let i = 0; i < regTeamIds.length; i += 50) {
      const chunk = regTeamIds.slice(i, i + 50);
      const rows = await db.prepare(
        `SELECT t.id as team_id, ${TEAM_NAME_SQL} as team_name, t.logo_url as team_logo, t.state as team_state FROM teams t WHERE t.id IN (${chunk.map(() => '?').join(',')})`
      ).bind(...chunk).all<TeamMeta>();
      for (const r of (rows.results || [])) meta.set(r.team_id, r);
    }
    for (const r of regOnly) {
      if (!divMeta.has(r.div_id)) {
        const row = await db.prepare('SELECT age_group, division_level FROM event_divisions WHERE id = ?').bind(r.div_id).first<any>();
        if (row) divMeta.set(r.div_id, row);
      }
      const key = poolKey(r.div_id, null);
      if (!buckets.has(key)) { buckets.set(key, new Map()); finalsByBucket.set(key, []); poolComplete.set(key, false); }
      const bucket = buckets.get(key)!;
      if (!bucket.has(r.team_id)) {
        const m = meta.get(r.team_id);
        const dm = divMeta.get(r.div_id);
        bucket.set(r.team_id, {
          event_division_id: r.div_id,
          age_group: dm?.age_group || '',
          division_level: dm?.division_level || null,
          pool_name: null,
          team_id: r.team_id,
          team_name: m?.team_name || 'Unknown Team',
          team_state: m?.team_state || null,
          team_logo: m?.team_logo || null,
          games_played: 0, wins: 0, losses: 0, ties: 0,
          goals_for: 0, goals_against: 0, points: 0, goal_differential: 0, capped_diff: 0,
          pims: 0, rank: 0, tiebreaker: null,
        });
      }
    }
  } catch {}

  const standings: StandingRow[] = [];
  for (const [key, bucket] of buckets) {
    const rows = Array.from(bucket.values());
    for (const r of rows) {
      r.points = r.wins * 2 + r.ties;
      // Displayed +/- is the capped differential (max +/-5 per game), same
      // number the tiebreaks use; GF/GA stay actual
      r.goal_differential = r.capped_diff ?? (r.goals_for - r.goals_against);
    }
    const finals = finalsByBucket.get(key) || [];
    rankPool(rows, finals);
    standings.push(...rows);
  }

  // Manual order overrides (admin Standings tab drag-and-drop) apply to
  // single-pool divisions, then a 6-team division splits Blue (top 3) /
  // Grey (bottom 3) automatically - which also lets "1st Blue" style
  // bracket seeds resolve.
  try {
    const ov = (await db.prepare(
      'SELECT event_division_id, team_id, sort_order FROM standings_overrides WHERE event_id = ?'
    ).bind(eventId).all<any>()).results || [];
    const ovByDiv = new Map<string, Map<string, number>>();
    for (const o of ov) {
      if (!ovByDiv.has(o.event_division_id)) ovByDiv.set(o.event_division_id, new Map());
      ovByDiv.get(o.event_division_id)!.set(o.team_id, o.sort_order);
    }
    const byDiv = new Map<string, StandingRow[]>();
    for (const r of standings) {
      if (!byDiv.has(r.event_division_id)) byDiv.set(r.event_division_id, []);
      byDiv.get(r.event_division_id)!.push(r);
    }
    for (const [divId, rows] of byDiv) {
      const singlePool = rows.every(r => !(r.pool_name || '').trim());
      if (!singlePool) continue;
      // Stats-based order BEFORE any manual re-sort: once a 6-team division
      // splits, game results (not drag position) must rank teams within a pool
      const statRank = new Map(rows.map(r => [r.team_id, r.rank]));
      const statTB = new Map(rows.map(r => [r.team_id, r.tiebreaker]));
      const anyFinals = rows.some(r => r.games_played > 0);
      const ord = ovByDiv.get(divId);
      if (ord && ord.size > 0) {
        rows.sort((a, b) => {
          const oa = ord.has(a.team_id) ? ord.get(a.team_id)! : 1000 + a.rank;
          const ob = ord.has(b.team_id) ? ord.get(b.team_id)! : 1000 + b.rank;
          return oa - ob;
        });
        rows.forEach((r, i) => { r.rank = i + 1; if (ord.has(r.team_id)) r.tiebreaker = 'manual'; });
      }
      // Non-split divisions: manual order is a pre-tournament display only.
      // Once ANY game is final, results rank the table (seeds resolve from
      // play) - the 6-team case below keeps the order for pool MEMBERSHIP.
      if (rows.length !== 6 && ord && ord.size > 0 && anyFinals) {
        rows.sort((a, b) => (statRank.get(a.team_id) || 99) - (statRank.get(b.team_id) || 99));
        rows.forEach((r, i) => { r.rank = i + 1; r.tiebreaker = statTB.get(r.team_id) || r.tiebreaker; });
      }
      if (rows.length === 6) {
        const baseComplete = poolComplete.get(poolKey(divId, null)) || false;
        // Manual order (or stats) decides WHO is Blue vs Grey...
        rows.sort((a, b) => a.rank - b.rank);
        rows.forEach((r, i) => {
          r.pool_name = i < 3 ? 'Blue' : 'Grey';
          // Split-pool bookkeeping for the bracket resolver: membership is
          // only guaranteed stable when the admin order pinned it
          (r as any).split_division = true;
          (r as any).pool_pinned = !!(ord && ord.size > 0);
        });
        // ...but once games are final, results rank teams INSIDE each pool.
        // The tiebreak ladder must re-run WITHIN the pool, not reuse the
        // division-wide rank: a 3-way points tie across both pools (where
        // head-to-head is skipped) can be a 2-way tie inside one pool,
        // where head-to-head decides (Elf Games Pee Wee C, 12/13/26).
        for (const pool of ['Blue', 'Grey']) {
          const trio = rows.filter(r => r.pool_name === pool);
          if (anyFinals) {
            const finals = finalsByBucket.get(poolKey(divId, null)) || [];
            trio.forEach(r => { r.tiebreaker = null; });
            rankPool(trio, finals);
          } else {
            trio.forEach((r, i) => { r.rank = i + 1; });
          }
        }
        poolComplete.set(poolKey(divId, 'Blue'), baseComplete);
        poolComplete.set(poolKey(divId, 'Grey'), baseComplete);
      }
    }
  } catch {}

  standings.sort((a, b) =>
    a.age_group.localeCompare(b.age_group) ||
    (a.division_level || '').localeCompare(b.division_level || '') ||
    (a.pool_name || '').localeCompare(b.pool_name || '') ||
    a.rank - b.rank
  );

  return { standings, poolComplete };
}

/** Head-to-head points between exactly two teams across their pool meetings. */
function headToHead(finals: PoolGame[], a: string, b: string): number {
  // positive -> a ahead, negative -> b ahead, 0 -> even
  let aPts = 0, bPts = 0;
  for (const g of finals) {
    const pair = [g.home_team_id, g.away_team_id];
    if (!(pair.includes(a) && pair.includes(b))) continue;
    if (g.home_score === g.away_score) { aPts += 1; bPts += 1; continue; }
    const winner = g.home_score > g.away_score ? g.home_team_id : g.away_team_id;
    if (winner === a) aPts += 2; else bPts += 2;
  }
  return aPts - bPts;
}

function rankPool(rows: StandingRow[], finals: PoolGame[]) {
  rows.sort((a, b) => b.points - a.points);

  // Break rows into tie groups on points, resolve each group
  const ranked: StandingRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const group = rows.filter(r => r.points === rows[i].points);
    if (group.length === 1) {
      ranked.push(group[0]);
    } else if (group.length === 2) {
      const [a, b] = group;
      const h2h = headToHead(finals, a.team_id, b.team_id);
      if (h2h !== 0) {
        const pair = h2h > 0 ? [a, b] : [b, a];
        pair[0].tiebreaker = 'head-to-head'; pair[1].tiebreaker = 'head-to-head';
        ranked.push(...pair);
      } else {
        ranked.push(...resolveByStats(group));
      }
    } else {
      ranked.push(...resolveByStats(group));
    }
    i += group.length;
  }

  ranked.forEach((r, idx) => { r.rank = idx + 1; });
  rows.length = 0;
  rows.push(...ranked);
}

function resolveByStats(group: StandingRow[]): StandingRow[] {
  const cd = (r: StandingRow) => r.capped_diff ?? r.goal_differential;
  const sorted = [...group].sort((a, b) =>
    b.wins - a.wins ||
    cd(b) - cd(a) ||
    a.goals_against - b.goals_against ||
    b.goals_for - a.goals_for ||
    a.pims - b.pims ||
    a.team_name.localeCompare(b.team_name)
  );
  for (let j = 0; j < sorted.length; j++) {
    const r = sorted[j];
    const peer = sorted.find(o => o !== r &&
      o.wins === r.wins && cd(o) === cd(r) &&
      o.goals_against === r.goals_against && o.goals_for === r.goals_for && o.pims === r.pims);
    r.tiebreaker = peer ? 'unresolved' : (r.tiebreaker || 'stats');
  }
  return sorted;
}

// ==========================================
// Bracket auto-advancement
// ==========================================

interface BracketGame {
  id: string;
  event_division_id: string;
  game_number: number | null;
  game_type: string;
  status: string;
  home_team_id: string | null;
  away_team_id: string | null;
  home_placeholder: string | null;
  away_placeholder: string | null;
  home_score: number;
  away_score: number;
}

const PLACE_RE = /^\s*(\d+)\s*(?:(?:st|nd|rd|th)\s*(?:place)?|place)\s*(?:pool\s*)?(.*?)\s*$/i;
const WINNER_RE = /^\s*winner\s*(?:of\s*)?(?:game\s*)?#?\s*(\d+)\s*$/i;
const LOSER_RE = /^\s*loser\s*(?:of\s*)?(?:game\s*)?#?\s*(\d+)\s*$/i;

/*
  EARLY SEED CLINCH: rank R in a pool is decided before the pool finishes
  when one team T satisfies all of:
  - T has no remaining pool games (its point total is final)
  - exactly R-1 teams are guaranteed to finish strictly above T (their
    CURRENT points already exceed T's - they can't lose points)
  - every other team is guaranteed strictly below (even winning out,
    max points < T's points)
  Strict inequalities mean no one can ever TIE T, so the tiebreak ladder
  (goal diff etc, which depends on unplayed games) can never touch T's rank.
*/
function clinchedTeamForRank(
  rows: StandingRow[],
  rank: number,
  remaining: Map<string, number>
): string | null {
  for (const t of rows) {
    if ((remaining.get(t.team_id) || 0) > 0) continue;
    let above = 0;
    let ok = true;
    for (const o of rows) {
      if (o.team_id === t.team_id) continue;
      const oMax = o.points + 2 * (remaining.get(o.team_id) || 0);
      if (o.points > t.points) above++;
      else if (oMax < t.points) { /* locked below */ }
      else { ok = false; break; }
    }
    if (ok && above === rank - 1) return t.team_id;
  }
  return null;
}

export async function resolveBracketGames(
  db: D1Database,
  eventId: string,
  opts: { force?: boolean } = {}
): Promise<{ filled: number; details: string[] }> {
  const details: string[] = [];
  let filled = 0;

  const games = ((await db.prepare(`
    SELECT id, event_division_id, game_number, game_type, status,
           home_team_id, away_team_id, home_placeholder, away_placeholder,
           home_score, away_score, COALESCE(seed_locked, 0) as seed_locked,
           COALESCE(counts_toward_standings, 1) as counts_toward_standings
    FROM games WHERE event_id = ?
  `).bind(eventId).all<BracketGame>()).results || []);

  const byNumber = new Map<number, BracketGame>();
  for (const g of games) { if (g.game_number != null) byNumber.set(g.game_number, g); }

  const { standings, poolComplete } = await computeStandings(db, eventId);

  // Unplayed pool games per team - fuels the early-clinch check
  const remainingPool = new Map<string, number>();
  for (const g of games) {
    if (g.game_type !== 'pool' || g.status === 'final' || !(g as any).counts_toward_standings) continue;
    for (const tid of [g.home_team_id, g.away_team_id]) {
      if (tid) remainingPool.set(tid, (remainingPool.get(tid) || 0) + 1);
    }
  }

  const resolveSlot = (g: BracketGame, placeholder: string | null): { teamId: string | null; note?: string } => {
    if (!placeholder) return { teamId: null };

    let m = placeholder.match(PLACE_RE);
    if (m) {
      const rank = parseInt(m[1], 10);
      const label = (m[2] || '').trim().toLowerCase();
      const divRows = standings.filter(r => r.event_division_id === g.event_division_id);
      const pools = Array.from(new Set(divRows.map(r => (r.pool_name || '').trim().toLowerCase())));
      let pool: string;
      if (label) {
        const match = pools.find(p => p === label || p === `pool ${label}` || `pool ${p}` === label);
        if (match === undefined) return { teamId: null, note: `no pool matching "${m[2]}"` };
        pool = match;
      } else if (pools.length === 1) {
        pool = pools[0];
      } else {
        return { teamId: null, note: 'placeholder names no pool and division has several' };
      }
      const key = `${g.event_division_id}|${pool}`;
      if (!poolComplete.get(key)) {
        const poolRows = divRows.filter(r => (r.pool_name || '').trim().toLowerCase() === pool);
        // If EVERY team in this pool has played out its schedule, the pool
        // is decided even while the rest of the division plays on - the
        // tiebreak ladder is computed from final games only. For 6-team
        // split divisions this needs the admin order pinning membership.
        const allDone = poolRows.length > 0 && poolRows.every(r => (remainingPool.get(r.team_id) || 0) === 0);
        const membershipStable = poolRows.every(r => !(r as any).split_division || (r as any).pool_pinned);
        if (allDone && membershipStable) {
          const row = poolRows.find(r => r.rank === rank);
          if (!row) return { teamId: null, note: `no rank ${rank} in pool "${pool}"` };
          if (row.tiebreaker === 'unresolved') return { teamId: null, note: `rank ${rank} tie unresolved — needs admin decision` };
          return { teamId: row.team_id };
        }
        // Otherwise fill only ranks mathematically locked on points
        const clinched = clinchedTeamForRank(poolRows, rank, remainingPool);
        if (clinched) return { teamId: clinched };
        return { teamId: null, note: `pool "${pool || '(default)'}" not finished` };
      }
      const row = divRows.find(r => (r.pool_name || '').trim().toLowerCase() === pool && r.rank === rank);
      if (!row) return { teamId: null, note: `no rank ${rank} in pool "${pool}"` };
      if (row.tiebreaker === 'unresolved') return { teamId: null, note: `rank ${rank} tie unresolved — needs admin decision` };
      return { teamId: row.team_id };
    }

    m = placeholder.match(WINNER_RE) || placeholder.match(LOSER_RE);
    if (m) {
      const wantLoser = LOSER_RE.test(placeholder);
      const src = byNumber.get(parseInt(m[1], 10));
      if (!src) return { teamId: null, note: `game ${m[1]} not found` };
      if (src.status !== 'final') return { teamId: null, note: `game ${m[1]} not final` };
      if (!src.home_team_id || !src.away_team_id) return { teamId: null, note: `game ${m[1]} has unresolved teams` };
      if (src.home_score === src.away_score) return { teamId: null, note: `game ${m[1]} ended tied — needs admin decision` };
      const winner = src.home_score > src.away_score ? src.home_team_id : src.away_team_id;
      const loser = winner === src.home_team_id ? src.away_team_id : src.home_team_id;
      return { teamId: wantLoser ? loser : winner };
    }

    return { teamId: null };
  };

  for (const g of games) {
    if (g.game_type === 'pool') continue;
    // Staff seeding decisions are final: a locked game (admin lock toggle)
    // never has filled slots rewritten, even with force; empty slots on the
    // same game still auto-fill as pools finish
    const rewritable = opts.force && g.status === 'scheduled' && !(g as any).seed_locked;
    const slots: Array<['home' | 'away', string | null, string | null]> = [
      ['home', g.home_team_id, g.home_placeholder],
      ['away', g.away_team_id, g.away_placeholder],
    ];
    for (const [side, currentId, placeholder] of slots) {
      if (currentId && !rewritable) continue;
      const { teamId, note } = resolveSlot(g, placeholder);
      if (note) details.push(`Game ${g.game_number ?? g.id.slice(0, 8)} ${side}: ${note}`);
      if (teamId && teamId !== currentId) {
        await db.prepare(
          `UPDATE games SET ${side === 'home' ? 'home_team_id' : 'away_team_id'} = ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(teamId, g.id).run();
        filled++;
        details.push(`Game ${g.game_number ?? g.id.slice(0, 8)} ${side}: filled from "${placeholder}"`);
        if (side === 'home') g.home_team_id = teamId; else g.away_team_id = teamId;
        if (g.game_number != null) byNumber.set(g.game_number, g);
      }
    }
  }

  // A newly-filled bracket game can feed a later "Winner Game N" slot in the
  // same pass (championship waiting on a semifinal that just resolved) — but
  // only source games that are FINAL feed forward, and those were current in
  // byNumber, so a single pass is enough; deeper chains resolve on the next
  // game_end call. Run once more only if we filled anything, to be safe.
  return { filled, details };
}
