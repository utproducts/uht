import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import type { Env } from '../types';
import { authMiddleware, requireRole } from '../middleware/auth';
import { verifyGameWriteAccess, verifySheetReadAccess } from '../lib/game-access';
import { computeStandings, resolveBracketGames } from '../lib/standings';
import { notifyGameFinalPush, notifyGameDelayPush, notifyGameStartPush, notifyScoresheetPush, notifyThreeStarsPush } from '../lib/push';
import { autoAssignThreeStars } from '../lib/three-stars';

export const scoringRoutes = new Hono<{ Bindings: Env }>();

// Gate for score-writing endpoints: validated event PIN, or a JWT whose user
// holds admin/director/scorekeeper (fresh from DB). See lib/game-access.ts.
// Workers terminates floating promises when the response returns — background
// work (bracket resolution, coach SMS) must go through executionCtx.waitUntil.
function keepAlive(c: any, p: Promise<any>) {
  const guarded = p.catch((err: any) => console.error('Background task error:', err));
  try { c.executionCtx.waitUntil(guarded); } catch { /* non-Workers env — let it float */ }
}


// Claimed-events scope for PIN directors (admins exempt): returns SQL filter
async function directorClaimFilter(db: any, user: any, alias = 'e'): Promise<{ sql: string; binds: any[] }> {
  if ((user.roles || []).includes('admin')) return { sql: '', binds: [] };
  // Claims on completed events don't count — access ends the day after end_date
  const claims = (await db.prepare(`
    SELECT ed.event_id FROM event_directors ed
    JOIN events e2 ON e2.id = ed.event_id
    WHERE ed.user_id = ? AND date(COALESCE(e2.end_date, e2.start_date), '+1 day') >= date('now')
  `).bind(user.id).all()).results || [];
  // No claims = no events. Director is self-addable in the app, so an
  // unclaimed director must see nothing until they enter an event PIN.
  if (claims.length === 0) return { sql: ' AND 1 = 0', binds: [] };
  return { sql: ` AND ${alias}.id IN (${claims.map(() => '?').join(',')})`, binds: (claims as any[]).map((r: any) => r.event_id) };
}

const scorekeeperOrStaff = async (c: any, next: any) => {
  const access = await verifyGameWriteAccess(c, c.req.param('gameId'));
  if (!access.ok) {
    return c.json({ success: false, error: access.error }, (access.status || 401) as any);
  }
  await next();
};

// ==========================================
// USA HOCKEY PENALTY CODES
// ==========================================
const USA_HOCKEY_PENALTIES: Record<string, { name: string; minutes: number; category: string }> = {
  // Minors (2 min)
  'BOARD': { name: 'Boarding', minutes: 2, category: 'minor' },
  'BODYCHK': { name: 'Body Checking (Non-Check)', minutes: 2, category: 'minor' },
  'BRKSTK': { name: 'Broken Stick', minutes: 2, category: 'minor' },
  'CHARGE': { name: 'Charging', minutes: 2, category: 'minor' },
  'CLIP': { name: 'Clipping', minutes: 2, category: 'minor' },
  'CROSS': { name: 'Cross-Checking', minutes: 2, category: 'minor' },
  'DELAY': { name: 'Delay of Game', minutes: 2, category: 'minor' },
  'DIVE': { name: 'Diving / Embellishment', minutes: 2, category: 'minor' },
  'ELBOW': { name: 'Elbowing', minutes: 2, category: 'minor' },
  'EQUIP': { name: 'Equipment Violation', minutes: 2, category: 'minor' },
  'FACEMASK': { name: 'Holding the Facemask', minutes: 2, category: 'minor' },
  'GOALI': { name: 'Goalkeeper Interference', minutes: 2, category: 'minor' },
  'HANDPUCK': { name: 'Closing Hand on Puck', minutes: 2, category: 'minor' },
  'HC': { name: 'Head Contact', minutes: 2, category: 'minor' },
  'HE': { name: 'Head or Neck Restraint', minutes: 2, category: 'minor' },
  'HIGHST': { name: 'High-Sticking', minutes: 2, category: 'minor' },
  'HOLD': { name: 'Holding', minutes: 2, category: 'minor' },
  'HOLDST': { name: 'Holding the Stick', minutes: 2, category: 'minor' },
  'HOOK': { name: 'Hooking', minutes: 2, category: 'minor' },
  'INTER': { name: 'Interference', minutes: 2, category: 'minor' },
  'KNEE': { name: 'Kneeing', minutes: 2, category: 'minor' },
  'LATEHIT': { name: 'Late Hit', minutes: 2, category: 'minor' },
  'LEAVEBENCH': { name: 'Leaving the Bench', minutes: 2, category: 'minor' },
  'ROUGH': { name: 'Roughing', minutes: 2, category: 'minor' },
  'SLASH': { name: 'Slashing', minutes: 2, category: 'minor' },
  'SLEW': { name: 'Slew Footing', minutes: 2, category: 'minor' },
  'SPEAR': { name: 'Spearing', minutes: 2, category: 'minor' },
  'THROWSTK': { name: 'Throwing Stick', minutes: 2, category: 'minor' },
  'TRIP': { name: 'Tripping', minutes: 2, category: 'minor' },
  'UNSPORT': { name: 'Unsportsmanlike Conduct', minutes: 2, category: 'minor' },
  'BENCH': { name: 'Bench Minor', minutes: 2, category: 'minor' },
  'TOOMANY': { name: 'Too Many Players', minutes: 2, category: 'minor' },
  // Double minors (4 min)
  'HC4': { name: 'Head Contact (Double)', minutes: 4, category: 'double' },
  'HIGHST4': { name: 'High-Sticking (Double)', minutes: 4, category: 'double' },
  'BUTT4': { name: 'Butt-Ending (Double)', minutes: 4, category: 'double' },
  'SPEAR4': { name: 'Spearing (Double)', minutes: 4, category: 'double' },
  // Majors (5 min)
  'BOARD5': { name: 'Boarding (Major)', minutes: 5, category: 'major' },
  'CHARGE5': { name: 'Charging (Major)', minutes: 5, category: 'major' },
  'CHECK5': { name: 'Checking from Behind (Major)', minutes: 5, category: 'major' },
  'CLIP5': { name: 'Clipping (Major)', minutes: 5, category: 'major' },
  'CROSS5': { name: 'Cross-Checking (Major)', minutes: 5, category: 'major' },
  'ELBOW5': { name: 'Elbowing (Major)', minutes: 5, category: 'major' },
  'FIGHT': { name: 'Fighting', minutes: 5, category: 'major' },
  'FACEMASK5': { name: 'Grabbing Facemask (Major)', minutes: 5, category: 'major' },
  'HIGHST5': { name: 'High-Sticking (Major)', minutes: 5, category: 'major' },
  'INTER5': { name: 'Interference (Major)', minutes: 5, category: 'major' },
  'KNEE5': { name: 'Kneeing (Major)', minutes: 5, category: 'major' },
  'ROUGH5': { name: 'Roughing (Major)', minutes: 5, category: 'major' },
  'SLASH5': { name: 'Slashing (Major)', minutes: 5, category: 'major' },
  'SPEAR5': { name: 'Spearing (Major)', minutes: 5, category: 'major' },
  // Misconducts (10 min)
  'MISC': { name: 'Misconduct', minutes: 10, category: 'misconduct' },
  'UNSPORTM': { name: 'Unsportsmanlike Misconduct', minutes: 10, category: 'misconduct' },
  'ABUSE': { name: 'Abuse of Officials', minutes: 10, category: 'misconduct' },
  'HCM': { name: 'Head Contact Misconduct', minutes: 10, category: 'misconduct' },
  // Game misconducts
  'GMSC': { name: 'Game Misconduct', minutes: 10, category: 'game_misconduct' },
  'ABUSEGM': { name: 'Abuse of Officials (Game)', minutes: 10, category: 'game_misconduct' },
  'CHECKGM': { name: 'Checking from Behind (Game)', minutes: 10, category: 'game_misconduct' },
  // Match penalties (ejection)
  'MATCH': { name: 'Match - Attempt to Injure', minutes: 5, category: 'match' },
  'HEADBUTT': { name: 'Head-Butting (Match)', minutes: 5, category: 'match' },
  'KICK': { name: 'Kicking (Match)', minutes: 5, category: 'match' },
  'BUTTM': { name: 'Butt-Ending (Match)', minutes: 5, category: 'match' },
  'SPEARM': { name: 'Spearing (Match)', minutes: 5, category: 'match' },
};

// ==========================================
// SCOREKEEPER PIN AUTH
// ==========================================

// Verify PIN and get games for scorekeeper
scoringRoutes.post('/scorekeeper/auth', zValidator('json', z.object({ pin: z.string().min(4).max(8), eventId: z.string().optional() })), async (c) => {
  const { pin, eventId } = c.req.valid('json');
  const db = c.env.DB;

  try {
    // Find the PIN — optionally scoped to event
    let pinQuery = 'SELECT sp.*, e.name as event_name, e.start_date, e.end_date, e.venue_id FROM scorekeeper_pins sp JOIN events e ON e.id = sp.event_id WHERE sp.pin_code = ? AND sp.is_active = 1';
    const params: string[] = [pin];
    if (eventId) { pinQuery += ' AND sp.event_id = ?'; params.push(eventId); }
    pinQuery += ' LIMIT 1';

    const pinRecord = await db.prepare(pinQuery).bind(...params).first<any>();
    if (!pinRecord) {
      return c.json({ success: false, error: 'Invalid PIN' }, 401);
    }

    // Get today's games for this event (or all if within event window)
    const games = await db.prepare(`
      SELECT g.*,
        COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, ht.logo_url as home_team_logo,
        COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name, at2.logo_url as away_team_logo,
        vr.name as rink_name, v.name as venue_name,
        ed.age_group, ed.division_level
      FROM games g
      LEFT JOIN teams ht ON ht.id = g.home_team_id
      LEFT JOIN teams at2 ON at2.id = g.away_team_id
      LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
      LEFT JOIN venues v ON v.id = g.venue_id
      LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
      WHERE g.event_id = ?
      AND g.status IN ('scheduled', 'warmup', 'in_progress', 'intermission', 'final')
      ORDER BY g.start_time ASC, g.game_number ASC
    `).bind(pinRecord.event_id).all();

    // If PIN is rink-scoped, filter to that rink
    let filteredGames = games.results || [];
    if (pinRecord.rink_id) {
      filteredGames = filteredGames.filter((g: any) => g.rink_id === pinRecord.rink_id);
    }

    return c.json({
      success: true,
      data: {
        eventId: pinRecord.event_id,
        eventName: pinRecord.event_name,
        rinkId: pinRecord.rink_id,
        label: pinRecord.label,
        games: filteredGames,
      },
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Auth failed' }, 500);
  }
});

// ==========================================
// ADMIN: Manage scorekeeper PINs
// ==========================================
scoringRoutes.get('/events/:eventId/pins', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;
  const pins = await db.prepare(`
    SELECT sp.*, vr.name as rink_name
    FROM scorekeeper_pins sp
    LEFT JOIN venue_rinks vr ON vr.id = sp.rink_id
    WHERE sp.event_id = ?
    ORDER BY sp.created_at ASC
  `).bind(eventId).all();
  return c.json({ success: true, data: pins.results });
});

scoringRoutes.post('/events/:eventId/pins', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  pinCode: z.string().min(4).max(8),
  rinkId: z.string().optional(),
  label: z.string().optional(),
})), async (c) => {
  const eventId = c.req.param('eventId');
  const { pinCode, rinkId, label } = c.req.valid('json');
  const db = c.env.DB;
  const id = crypto.randomUUID().replace(/-/g, '');
  // A PIN shared by two live events sends scorekeepers into the wrong one
  const clash = await db.prepare(`
    SELECT e.name FROM scorekeeper_pins sp JOIN events e ON e.id = sp.event_id
    WHERE sp.pin_code = ? AND sp.event_id != ? AND sp.is_active = 1
      AND date(e.end_date) >= date('now', '-1 day') LIMIT 1
  `).bind(pinCode, eventId).first<any>();
  if (clash) {
    return c.json({ success: false, error: `PIN ${pinCode} is already in use by ${clash.name}. Pick a different PIN.` }, 409);
  }
  try {
    await db.prepare('INSERT INTO scorekeeper_pins (id, event_id, pin_code, rink_id, label) VALUES (?, ?, ?, ?, ?)')
      .bind(id, eventId, pinCode, rinkId || null, label || null).run();
    return c.json({ success: true, data: { id } }, 201);
  } catch (err: any) {
    return c.json({ success: false, error: 'PIN already exists for this event' }, 409);
  }
});

scoringRoutes.delete('/events/:eventId/pins/:pinId', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const pinId = c.req.param('pinId');
  const db = c.env.DB;
  await db.prepare('DELETE FROM scorekeeper_pins WHERE id = ?').bind(pinId).run();
  return c.json({ success: true });
});

// Does the request carry a valid admin/director token? Used to let staff
// through the hidden-schedule gates below (bad/absent token = not staff)
async function isStaffRequest(c: any, db: any): Promise<boolean> {
  const ah = c.req.header('Authorization');
  const tk = ah?.startsWith('Bearer ') ? ah.slice(7) : null;
  if (!tk || !c.env.JWT_SECRET) return false;
  try {
    const jose = await import('jose');
    const secret = new TextEncoder().encode(c.env.JWT_SECRET);
    const { payload } = await jose.jwtVerify(tk, secret) as any;
    const rr: any = await db.prepare('SELECT role FROM user_roles WHERE user_id = ?').bind(payload.sub).all();
    return (rr.results || []).some((r: any) => ['admin', 'director'].includes(r.role));
  } catch { return false; }
}

// ==========================================
// PUBLIC: Get games for an event
// ==========================================
scoringRoutes.get('/events/:eventId/games', async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;
  const { division_id, status, date } = c.req.query();

  // Hidden schedule hides this list too - it is the app's Scores tab, and
  // was the one place teams could still read the full schedule after an
  // admin unpublished it. Staff keep access for director tools pre-publish
  const ev = await db.prepare('SELECT schedule_published FROM events WHERE id = ?').bind(eventId).first<any>();
  if (ev && !ev.schedule_published && !(await isStaffRequest(c, db))) {
    return c.json({ success: true, data: [] });
  }

  let query = `
    SELECT g.*,
      COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, ht.logo_url as home_team_logo,
      COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name, at2.logo_url as away_team_logo,
      vr.name as rink_name, v.name as venue_name,
      ed.age_group, ed.division_level
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
    LEFT JOIN venues v ON v.id = g.venue_id
    LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
    WHERE g.event_id = ?
  `;
  const params: string[] = [eventId];

  if (division_id) { query += ' AND g.event_division_id = ?'; params.push(division_id); }
  if (status) { query += ' AND g.status = ?'; params.push(status); }
  if (date) { query += ' AND DATE(g.start_time) = ?'; params.push(date); }

  query += ' ORDER BY g.start_time ASC, g.game_number ASC';
  const result = await db.prepare(query).bind(...params).all();

  return c.json({ success: true, data: result.results });
});

// ==========================================
// PUBLIC: Locker rooms defined on the venues this event plays at
// (for assignment dropdowns - rooms are created per rink on the venue admin page)
// ==========================================
scoringRoutes.get('/events/:eventId/locker-rooms', async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;

  const result = await db.prepare(`
    SELECT lr.id, lr.name, lr.sort_order, vr.venue_id, vr.id as rink_id, vr.name as rink_name
    FROM locker_rooms lr
    JOIN venue_rinks vr ON vr.id = lr.rink_id
    WHERE vr.venue_id IN (SELECT DISTINCT venue_id FROM games WHERE event_id = ? AND venue_id IS NOT NULL)
    ORDER BY lr.sort_order ASC, lr.name ASC
  `).bind(eventId).all();

  return c.json({ success: true, data: result.results });
});

// ==========================================
// PUBLIC: Get single game with events + shots
// ==========================================
scoringRoutes.get('/games/:gameId', async (c) => {
  const gameId = c.req.param('gameId');
  const db = c.env.DB;

  const game = await db.prepare(`
    SELECT g.*,
      COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, ht.logo_url as home_team_logo,
      COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name, at2.logo_url as away_team_logo,
      vr.name as rink_name, v.name as venue_name,
      ed.age_group, ed.division_level
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
    LEFT JOIN venues v ON v.id = g.venue_id
    LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
    WHERE g.id = ?
  `).bind(gameId).first();

  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

  const events = await db.prepare(`
    SELECT ge.*
    FROM game_events ge
    WHERE ge.game_id = ?
    ORDER BY ge.period ASC, (CAST(substr(COALESCE(ge.game_time,'0:0'), 1, instr(COALESCE(ge.game_time,'0:0'), ':') - 1) AS INTEGER) * 60 + CAST(substr(COALESCE(ge.game_time,'0:0'), instr(COALESCE(ge.game_time,'0:0'), ':') + 1) AS INTEGER)) DESC, ge.created_at ASC
  `).bind(gameId).all();

  const shots = await db.prepare('SELECT * FROM game_shots WHERE game_id = ? ORDER BY period ASC').bind(gameId).all();

  return c.json({ success: true, data: { ...game, events: events.results, shots: shots.results } });
});

// ==========================================
// SCOREKEEPER: Record game event (goal, penalty, shot, period, etc.)
// ==========================================
const gameEventSchema = z.object({
  eventType: z.enum([
    'goal', 'penalty', 'period_start', 'period_end',
    'game_start', 'game_end', 'timeout', 'goalie_pull', 'goalie_return',
  ]),
  // .nullable() everywhere: the web console sends explicit nulls for skipped
  // fields (assists especially), and plain .optional() rejected them - every
  // console goal without both assists 400'd silently (found 9/21 with Johnny)
  teamId: z.string().nullable().optional(),
  jerseyNumber: z.string().nullable().optional(),
  assist1Jersey: z.string().nullable().optional(),
  assist2Jersey: z.string().nullable().optional(),
  period: z.number().nullable().optional(),
  gameTime: z.string().nullable().optional(),
  penaltyCode: z.string().nullable().optional(),
  penaltyMinutes: z.number().nullable().optional(),
  penaltyEndTime: z.string().max(8).nullable().optional(), // time out of the box; auto-computed when omitted
  details: z.string().nullable().optional(),
  goalieJersey: z.string().nullable().optional(), // goalie the goal was scored on; 'EN' = empty net
  // Offline outbox replay id: the SAME clientEventId never records twice,
  // so flaky-wifi retries cannot double a goal
  clientEventId: z.string().nullable().optional(),
});

// Box-exit time: the clock counts DOWN, so going in at 11:13 for 2:00 means
// out at 9:13. A penalty that spills past the period shows 0:00; the
// scorekeeper edits the real out time when a goal releases the player early.
function computePenaltyEnd(gameTime: string | null | undefined, minutes: number | null | undefined): string | null {
  if (!gameTime || !minutes || minutes <= 0) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(gameTime).trim());
  if (!m) return null;
  let secs = parseInt(m[1], 10) * 60 + parseInt(m[2], 10) - Math.round(minutes * 60);
  if (secs < 0) secs = 0;
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
}

scoringRoutes.post('/games/:gameId/events', zValidator('json', gameEventSchema), async (c) => {
  const gameId = c.req.param('gameId');
  const data = c.req.valid('json');
  const db = c.env.DB;

  // Verify auth: PIN header, JWT Bearer token, or dev bypass
  const access = await verifyGameWriteAccess(c, gameId);
  if (!access.ok) {
    return c.json({ success: false, error: access.error }, (access.status || 401) as any);
  }

  try {
    // Resolve penalty info from code if provided
    let penaltyType = data.penaltyCode || null;
    let penaltyMinutes = data.penaltyMinutes || null;
    if (data.penaltyCode && USA_HOCKEY_PENALTIES[data.penaltyCode]) {
      const p = USA_HOCKEY_PENALTIES[data.penaltyCode];
      penaltyType = p.name;
      if (!penaltyMinutes) penaltyMinutes = p.minutes;
      // Game misconduct is an ejection recorded at 0:00 - the catalog's
      // default minutes must not overwrite the explicit zero
      if (data.details === 'game_misconduct') penaltyMinutes = 0;
    }

    // Idempotent replay: if this clientEventId already landed (response was
    // lost on bad wifi), succeed WITHOUT re-applying score/status effects
    if (data.clientEventId) {
      const dupe = await db.prepare('SELECT id FROM game_events WHERE game_id = ? AND client_event_id = ?')
        .bind(gameId, data.clientEventId).first<any>();
      if (dupe) return c.json({ success: true, data: { id: dupe.id, deduped: true } }, 200);
    }

    const penaltyEndTime = data.eventType === 'penalty'
      ? (data.penaltyEndTime || computePenaltyEnd(data.gameTime, penaltyMinutes))
      : null;

    const eventId = crypto.randomUUID().replace(/-/g, '');
    await db.prepare(`
      INSERT INTO game_events (id, game_id, event_type, team_id, jersey_number, assist1_jersey, assist2_jersey,
        period, game_time, penalty_type, penalty_minutes, penalty_end_time, details, goalie_jersey, client_event_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      eventId, gameId, data.eventType, data.teamId || null,
      data.jerseyNumber || null, data.assist1Jersey || null, data.assist2Jersey || null,
      data.period || null, data.gameTime || null,
      penaltyType, penaltyMinutes, penaltyEndTime, data.details || null, data.goalieJersey || null,
      data.clientEventId || null
    ).run();

    // If it's a goal, update the game score
    if (data.eventType === 'goal' && data.teamId) {
      const game = await db.prepare('SELECT home_team_id, away_team_id FROM games WHERE id = ?').bind(gameId).first<any>();
      if (game) {
        const isHome = data.teamId === game.home_team_id;
        const field = isHome ? 'home_score' : 'away_score';
        await db.prepare(`UPDATE games SET ${field} = ${field} + 1, updated_at = datetime('now') WHERE id = ?`).bind(gameId).run();
      }
    }

    // Update game status for period/game events
    if (data.eventType === 'game_start') {
      await db.prepare("UPDATE games SET status = 'in_progress', period = 1, updated_at = datetime('now') WHERE id = ?").bind(gameId).run();
      // "Starting now" push to both teams' followers (idempotent)
      keepAlive(c, notifyGameStartPush(db, gameId));
    } else if (data.eventType === 'game_end') {
      // Tied game: a recorded shootout settles it (+1 to the winner, like
      // the NHL). A tied bracket game with no decisive shootout cannot end -
      // game 66 at Monster Mash went final 4-4 because nothing enforced this.
      const endG = await db.prepare('SELECT home_team_id, away_team_id, home_score, away_score, game_type FROM games WHERE id = ?').bind(gameId).first<any>();
      if (endG && (endG.home_score || 0) === (endG.away_score || 0)) {
        const rounds = (await db.prepare("SELECT team_id, result FROM shootout_rounds WHERE game_id = ?").bind(gameId).all()).results || [];
        const soHome = (rounds as any[]).filter(r => r.team_id === endG.home_team_id && r.result === 'goal').length;
        const soAway = (rounds as any[]).filter(r => r.team_id === endG.away_team_id && r.result === 'goal').length;
        if (rounds.length > 0 && soHome !== soAway) {
          await db.prepare("UPDATE games SET home_score = home_score + ?, away_score = away_score + ?, is_shootout = 1, updated_at = datetime('now') WHERE id = ?")
            .bind(soHome > soAway ? 1 : 0, soAway > soHome ? 1 : 0, gameId).run();
        } else if (['quarterfinal', 'semifinal', 'championship'].includes(String(endG.game_type || ''))) {
          // Chad ruling 12/21: pool AND placement games may end tied - only
          // bracket games are forced to a winner. A recorded shootout still
          // settles any game type via the branch above.
          return c.json({
            success: false,
            error: rounds.length > 0
              ? 'The shootout is tied - keep recording attempts until one team leads, then end the game.'
              : 'This game cannot end tied. Record the shootout first (Menu > Shootout), then end the game - the winning goal is added automatically.',
          }, 400);
        }
      }
      await db.prepare("UPDATE games SET status = 'final', updated_at = datetime('now') WHERE id = ?").bind(gameId).run();
      // Coach texts + bracket auto-advance, kept alive past the response
      keepAlive(c, notifyCoachesOnFinal(db, c.env, gameId));
      keepAlive(c, db.prepare('SELECT event_id FROM games WHERE id = ?').bind(gameId).first<any>()
        .then((g: any) => g && resolveBracketGames(db, g.event_id)));
      keepAlive(c, notifyGameFinalPush(db, gameId));
      // Scoresheet push fires at referee sign-off, not at final
      keepAlive(c, autoAssignThreeStars(db, gameId).then(() => notifyThreeStarsPush(db, gameId)));
    } else if (data.eventType === 'period_start' && data.period) {
      await db.prepare("UPDATE games SET period = ?, status = 'in_progress', updated_at = datetime('now') WHERE id = ?").bind(data.period, gameId).run();
      // Period 4+ is overtime - flag the game so sheets and results say OT
      if (data.period >= 4) {
        await db.prepare('UPDATE games SET is_overtime = 1 WHERE id = ?').bind(gameId).run().catch(() => {});
      }
    } else if (data.eventType === 'period_end') {
      await db.prepare("UPDATE games SET status = 'intermission', updated_at = datetime('now') WHERE id = ?").bind(gameId).run();
    }

    return c.json({ success: true, data: { id: eventId } }, 201);
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to record event' }, 500);
  }
});

// ==========================================
// SCOREKEEPER: Edit a recorded goal/penalty line
// ==========================================
scoringRoutes.put('/games/:gameId/events/:eventId', zValidator('json', z.object({
  jerseyNumber: z.string().nullable().optional(),
  assist1Jersey: z.string().nullable().optional(),
  assist2Jersey: z.string().nullable().optional(),
  period: z.number().nullable().optional(),
  gameTime: z.string().nullable().optional(),
  penaltyCode: z.string().nullable().optional(),
  penaltyMinutes: z.number().nullable().optional(),
  penaltyEndTime: z.string().max(8).nullable().optional(),
  details: z.string().max(40).nullable().optional(), // goal strength: PP / SH / EN, or null for even strength
  goalieJersey: z.string().nullable().optional(),
})), async (c) => {
  const { gameId, eventId } = c.req.param();
  const data = c.req.valid('json');
  const db = c.env.DB;

  const access = await verifyGameWriteAccess(c, gameId);
  if (!access.ok) {
    return c.json({ success: false, error: access.error }, (access.status || 401) as any);
  }

  const updates: string[] = [];
  const params: any[] = [];
  const set = (col: string, val: any) => { updates.push(`${col} = ?`); params.push(val); };
  if (data.jerseyNumber !== undefined) set('jersey_number', data.jerseyNumber);
  if (data.assist1Jersey !== undefined) set('assist1_jersey', data.assist1Jersey);
  if (data.assist2Jersey !== undefined) set('assist2_jersey', data.assist2Jersey);
  if (data.period !== undefined && data.period !== null) set('period', data.period);
  if (data.gameTime !== undefined) set('game_time', data.gameTime);
  if (data.goalieJersey !== undefined) set('goalie_jersey', data.goalieJersey);
  if (data.penaltyCode !== undefined && data.penaltyCode) {
    const p = USA_HOCKEY_PENALTIES[data.penaltyCode];
    set('penalty_type', p ? p.name : data.penaltyCode);
    set('penalty_minutes', data.penaltyMinutes ?? (p ? p.minutes : null));
  } else if (data.penaltyMinutes !== undefined) {
    set('penalty_minutes', data.penaltyMinutes);
  }
  if (data.penaltyEndTime !== undefined) set('penalty_end_time', data.penaltyEndTime);
  if (data.details !== undefined) set('details', data.details);
  if (updates.length === 0) return c.json({ success: true });

  params.push(eventId, gameId);
  await db.prepare(`UPDATE game_events SET ${updates.join(', ')} WHERE id = ? AND game_id = ?`).bind(...params).run();
  return c.json({ success: true });
});

// ==========================================
// SCOREKEEPER: Delete/undo last event
// ==========================================
scoringRoutes.delete('/games/:gameId/events/:eventId', async (c) => {
  const { gameId, eventId } = c.req.param();
  const db = c.env.DB;

  const access = await verifyGameWriteAccess(c, gameId);
  if (!access.ok) {
    return c.json({ success: false, error: access.error }, (access.status || 401) as any);
  }

  try {
    // Get the event before deleting to reverse score if needed
    const event = await db.prepare('SELECT * FROM game_events WHERE id = ? AND game_id = ?').bind(eventId, gameId).first<any>();
    if (!event) return c.json({ success: false, error: 'Event not found' }, 404);

    // If it was a goal, decrement the score
    if (event.event_type === 'goal' && event.team_id) {
      const game = await db.prepare('SELECT home_team_id, away_team_id FROM games WHERE id = ?').bind(gameId).first<any>();
      if (game) {
        const isHome = event.team_id === game.home_team_id;
        const field = isHome ? 'home_score' : 'away_score';
        await db.prepare(`UPDATE games SET ${field} = MAX(0, ${field} - 1), updated_at = datetime('now') WHERE id = ?`).bind(gameId).run();
      }
    }

    await db.prepare('DELETE FROM game_events WHERE id = ?').bind(eventId).run();
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to delete event' }, 500);
  }
});

// ==========================================
// SCOREKEEPER: Update shot count per period
// ==========================================
scoringRoutes.post('/games/:gameId/shots', scorekeeperOrStaff, zValidator('json', z.object({
  teamId: z.string(),
  period: z.number(),
  shotCount: z.number().min(0),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { teamId, period, shotCount } = c.req.valid('json');
  const db = c.env.DB;

  try {
    // Upsert shot count
    const existing = await db.prepare('SELECT id FROM game_shots WHERE game_id = ? AND team_id = ? AND period = ?')
      .bind(gameId, teamId, period).first();

    if (existing) {
      await db.prepare('UPDATE game_shots SET shot_count = ? WHERE game_id = ? AND team_id = ? AND period = ?')
        .bind(shotCount, gameId, teamId, period).run();
    } else {
      const id = crypto.randomUUID().replace(/-/g, '');
      await db.prepare('INSERT INTO game_shots (id, game_id, team_id, period, shot_count) VALUES (?, ?, ?, ?, ?)')
        .bind(id, gameId, teamId, period, shotCount).run();
    }

    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to update shots' }, 500);
  }
});

// ==========================================
// PUBLIC: Get penalty codes list
// ==========================================
scoringRoutes.get('/penalty-codes', async (c) => {
  // DB-backed catalog (admin-editable misconduct flags); constant fallback
  try {
    const rows = (await c.env.DB.prepare('SELECT code, name, minutes, category, is_misconduct FROM penalty_catalog ORDER BY sort').all()).results || [];
    if (rows.length > 0) {
      const out: Record<string, any> = {};
      for (const r of rows as any[]) out[r.code] = { name: r.name, minutes: r.minutes, category: r.category, is_misconduct: !!r.is_misconduct };
      return c.json({ success: true, data: out });
    }
  } catch {}
  return c.json({ success: true, data: USA_HOCKEY_PENALTIES });
});

// Admin: the penalty catalog with per-penalty misconduct checkboxes
scoringRoutes.get('/penalty-catalog', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const rows = (await c.env.DB.prepare('SELECT code, name, minutes, category, is_misconduct FROM penalty_catalog ORDER BY sort').all()).results || [];
  return c.json({ success: true, data: rows });
});

scoringRoutes.put('/penalty-catalog/:code', authMiddleware, requireRole('admin'), zValidator('json', z.object({
  isMisconduct: z.boolean(),
})), async (c) => {
  const { isMisconduct } = c.req.valid('json');
  await c.env.DB.prepare('UPDATE penalty_catalog SET is_misconduct = ? WHERE code = ?')
    .bind(isMisconduct ? 1 : 0, c.req.param('code')).run();
  return c.json({ success: true });
});

// Admin: add a last-minute penalty. The scoring console loads the catalog
// fresh on every open, so a new penalty shows up in the app immediately.
scoringRoutes.post('/penalty-catalog', authMiddleware, requireRole('admin'), zValidator('json', z.object({
  name: z.string().trim().min(2).max(60),
  minutes: z.number().min(0.5).max(30),
})), async (c) => {
  const { name, minutes } = c.req.valid('json');
  const db = c.env.DB;
  const dupe = await db.prepare('SELECT code FROM penalty_catalog WHERE LOWER(name) = LOWER(?)').bind(name).first<any>();
  if (dupe) return c.json({ success: false, error: 'A penalty with that name already exists' }, 409);
  const category = minutes <= 2 ? 'minor' : minutes <= 4 ? 'double' : minutes <= 6 ? 'major' : 'misconduct';
  const slug = name.toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 16) || 'PEN';
  let code = `CUSTOM_${slug}`;
  if (await db.prepare('SELECT code FROM penalty_catalog WHERE code = ?').bind(code).first()) {
    code = `CUSTOM_${slug}_${Date.now().toString(36).toUpperCase()}`;
  }
  const maxSort = await db.prepare('SELECT COALESCE(MAX(sort), 0) AS s FROM penalty_catalog').first<any>();
  await db.prepare('INSERT INTO penalty_catalog (code, name, minutes, category, is_misconduct, sort) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(code, name, minutes, category, minutes >= 10 ? 1 : 0, (maxSort?.s || 0) + 1).run();
  return c.json({ success: true, data: { code, name, minutes, category } }, 201);
});

// Admin: remove a custom penalty (built-in USA Hockey entries stay)
scoringRoutes.delete('/penalty-catalog/:code', authMiddleware, requireRole('admin'), async (c) => {
  const code = c.req.param('code');
  if (!code.startsWith('CUSTOM_')) {
    return c.json({ success: false, error: 'Only custom penalties can be removed' }, 400);
  }
  await c.env.DB.prepare('DELETE FROM penalty_catalog WHERE code = ?').bind(code).run();
  return c.json({ success: true });
});

// ==========================================
// PUBLIC: Get standings for an event
// ==========================================
scoringRoutes.get('/events/:eventId/standings', async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;
  const { division_id } = c.req.query();

  // Hidden schedule hides standings too (they reveal the division fields).
  // Staff tokens (admin/director) still see them so the admin tab works.
  const ev = await db.prepare('SELECT schedule_published FROM events WHERE id = ?').bind(eventId).first<any>();
  if (ev && !ev.schedule_published && !(await isStaffRequest(c, db))) {
    return c.json({ success: true, data: [] });
  }

  // Tiebreaker-aware standings (lib/standings.ts): points, head-to-head,
  // wins, goal diff, fewest GA, most GF. Teams with no finals yet appear
  // with zeros so pre-tournament standings aren't empty. Response keeps the
  // legacy flat-array field names the web and app clients already read.
  try {
    const { standings } = await computeStandings(db, eventId, division_id || undefined);
    return c.json({ success: true, data: standings });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to compute standings' }, 500);
  }
});

// ==========================================
// ADMIN: Force bracket resolution (also runs automatically on every final)
// ==========================================
// Games starting within 2 hours (event-local) with unassigned locker rooms -
// drives the red banners on the director home card and Locker Rooms tool
scoringRoutes.get('/locker-alerts', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const user = c.get('user');
  const { eventLocalNow } = await import('../lib/push');
  const cf = await directorClaimFilter(db, user, 'events');
  const events = (await db.prepare(
    `SELECT id, name, timezone FROM events WHERE schedule_published = 1 AND date(end_date) >= date('now', '-1 day')${cf.sql.replace(' AND events.id', ' AND id')}`
  ).bind(...cf.binds).all()).results || [];
  const alerts: any[] = [];
  for (const ev of events as any[]) {
    const nowLocal = eventLocalNow(ev.timezone);
    const windowEnd = eventLocalNow(ev.timezone, 120);
    const games = (await db.prepare(`
      SELECT g.id as game_id, g.game_number, g.start_time, g.venue_id, g.rink_id,
        vr.name as rink_name, v.name as venue_name,
        g.home_locker_room, g.away_locker_room
      FROM games g
      LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
      LEFT JOIN venues v ON v.id = g.venue_id
      WHERE g.event_id = ? AND g.status = 'scheduled'
        AND g.start_time > ? AND g.start_time <= ?
        AND (g.home_locker_room IS NULL OR g.home_locker_room = '' OR g.away_locker_room IS NULL OR g.away_locker_room = '')
    `).bind(ev.id, nowLocal, windowEnd).all()).results || [];
    for (const g of games as any[]) alerts.push({ ...g, event_id: ev.id, event_name: ev.name });
  }
  return c.json({ success: true, data: alerts });
});

scoringRoutes.post('/events/:eventId/resolve-bracket', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const eventId = c.req.param('eventId');
  const body = await c.req.json().catch(() => ({})) as { force?: boolean };
  try {
    const result = await resolveBracketGames(c.env.DB, eventId as string, { force: !!body.force });
    return c.json({ success: true, data: result });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to resolve bracket' }, 500);
  }
});


/*
  Announcer script for the latest goal/penalty of a live game - the words a
  scorekeeper reads over the PA, and the line fans see on live game cards.
*/
export async function attachAnnouncements(db: any, games: any[]) {
  const live = games.filter(g => ['in_progress', 'intermission', 'warmup'].includes(g.status));
  for (const g of live) {
    try {
      const e = await db.prepare(`
        SELECT ge.*, p.first_name, p.last_name
        FROM game_events ge
        LEFT JOIN game_lineups gl ON gl.game_id = ge.game_id AND gl.team_id = ge.team_id AND gl.jersey_number = ge.jersey_number
        LEFT JOIN players p ON p.id = gl.player_id
        WHERE ge.game_id = ? AND ge.event_type IN ('goal', 'penalty')
        ORDER BY ge.created_at DESC LIMIT 1
      `).bind(g.id).first();
      if (!e) continue;

      const teamName = e.team_id === g.home_team_id ? (g.home_team_name || 'Home') : (g.away_team_name || 'Away');
      const playerName = async (jersey: string | null): Promise<string> => {
        if (!jersey) return '';
        if (jersey === e.jersey_number && (e.first_name || e.last_name)) {
          return ` ${`${e.first_name || ''} ${e.last_name || ''}`.trim().toUpperCase()}`;
        }
        const row = await db.prepare(`
          SELECT p.first_name, p.last_name FROM game_lineups gl
          JOIN players p ON p.id = gl.player_id
          WHERE gl.game_id = ? AND gl.team_id = ? AND gl.jersey_number = ? LIMIT 1
        `).bind(g.id, e.team_id, jersey).first();
        return row ? ` ${`${row.first_name || ''} ${row.last_name || ''}`.trim().toUpperCase()}` : '';
      };

      if (e.event_type === 'goal') {
        const scorer = `#${e.jersey_number || '?'}${await playerName(e.jersey_number)}`;
        const assists: string[] = [];
        for (const aj of [e.assist1_jersey, e.assist2_jersey]) {
          if (aj) assists.push(`#${aj}${await playerName(aj)}`);
        }
        g.announcement = `${teamName} goal scored by ${scorer}` +
          (assists.length ? `, assisted by ${assists.join(' and ')}` : ', unassisted') +
          (e.game_time ? `. Time of the goal, ${e.game_time}` : '') + '.';
      } else {
        const who = e.jersey_number === 'COACH'
          ? 'bench penalty to the coach'
          : `penalty to #${e.jersey_number || '?'}${await playerName(e.jersey_number)}`;
        g.announcement = `${teamName} ${who}, ` +
          `${e.penalty_minutes || 2} minutes for ${e.penalty_type || 'a penalty'}` +
          (e.game_time ? `. Time of the penalty, ${e.game_time}` : '') + '.';
      }
    } catch { /* a missing announcement never breaks the feed */ }
  }
}

// ==========================================
// PUBLIC: Live scores (all in-progress + recent final games)
// ==========================================
scoringRoutes.get('/events/:eventId/live', async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;

  const games = await db.prepare(`
    SELECT g.*,
      COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, ht.logo_url as home_team_logo,
      COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name, at2.logo_url as away_team_logo,
      vr.name as rink_name, v.name as venue_name,
      ed.age_group, ed.division_level
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
    LEFT JOIN venues v ON v.id = g.venue_id
    LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
    WHERE g.event_id = ?
    AND (g.status IN ('in_progress', 'intermission', 'warmup', 'delayed')
         OR (g.status = 'final' AND g.updated_at >= datetime('now', '-2 hours'))
         OR (g.status = 'scheduled' AND g.delay_minutes > 0))
    ORDER BY
      CASE g.status
        WHEN 'delayed' THEN 0
        WHEN 'in_progress' THEN 1
        WHEN 'intermission' THEN 2
        WHEN 'warmup' THEN 3
        WHEN 'scheduled' THEN 4
        WHEN 'final' THEN 5
      END,
      g.start_time ASC
  `).bind(eventId).all();

  // Get recent goals for each game
  const gameIds = (games.results || []).map((g: any) => g.id);
  const recentGoals: Record<string, any[]> = {};
  const shotsByGame: Record<string, any[]> = {};

  for (const gid of gameIds) {
    const goals = await db.prepare(`
      SELECT * FROM game_events
      WHERE game_id = ? AND event_type = 'goal'
      ORDER BY period ASC, (CAST(substr(COALESCE(game_time,'0:0'), 1, instr(COALESCE(game_time,'0:0'), ':') - 1) AS INTEGER) * 60 + CAST(substr(COALESCE(game_time,'0:0'), instr(COALESCE(game_time,'0:0'), ':') + 1) AS INTEGER)) DESC
    `).bind(gid).all();
    recentGoals[gid] = goals.results || [];

    const shots = await db.prepare('SELECT * FROM game_shots WHERE game_id = ? ORDER BY period ASC').bind(gid).all();
    shotsByGame[gid] = shots.results || [];
  }

  const liveOut = (games.results || []).map((g: any) => ({
    ...g,
    goals: recentGoals[g.id] || [],
    shots: shotsByGame[g.id] || [],
  }));
  await attachAnnouncements(db, liveOut);

  return c.json({ success: true, data: liveOut });
});

// ==========================================
// PUBLIC: Full schedule with delay cascade info
// ==========================================
scoringRoutes.get('/events/:eventId/schedule', async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;

  const games = await db.prepare(`
    SELECT g.id, g.game_number, g.start_time, g.end_time, g.game_type, g.pool_name,
      g.home_score, g.away_score, g.period, g.status, g.delay_minutes, g.delay_note,
      g.is_overtime, g.is_shootout,
      (SELECT group_concat(ts.star_number || '|' || COALESCE(ts.jersey_number,'') || '|' || COALESCE(ts.player_name,''), ';')
        FROM game_three_stars ts WHERE ts.game_id = g.id) as three_stars_str,
      g.delay_status, g.delay_reason, g.home_team_id, g.away_team_id,
      g.checked_in_at, g.rink_id, g.is_overtime, g.is_shootout,
      COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name,
      ht.logo_url as home_team_logo, at2.logo_url as away_team_logo,
      vr.name as rink_name, COALESCE(v2.name, v.name) as venue_name,
      ed.age_group, ed.division_level,
      COALESCE(g.home_locker_room, glr_home.name) as home_locker_room,
      COALESCE(g.away_locker_room, glr_away.name) as away_locker_room
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
    LEFT JOIN venues v2 ON v2.id = vr.venue_id
    LEFT JOIN venues v ON v.id = g.venue_id
    LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
    LEFT JOIN game_locker_rooms glr_h ON glr_h.game_id = g.id AND glr_h.team_id = g.home_team_id
    LEFT JOIN locker_rooms glr_home ON glr_home.id = glr_h.locker_room_id
    LEFT JOIN game_locker_rooms glr_a ON glr_a.game_id = g.id AND glr_a.team_id = g.away_team_id
    LEFT JOIN locker_rooms glr_away ON glr_away.id = glr_a.locker_room_id
    WHERE g.event_id = ? AND g.status != 'cancelled'
    ORDER BY g.start_time ASC, vr.name ASC
  `).bind(eventId).all();

  const enriched = applyDelayCascade((games.results || []) as any[]);

  await attachAnnouncements(db, enriched);
  return c.json({ success: true, data: enriched });
});

// Shared: enrich a time-ordered games list with cascading rink delays.
// A delay on one game pushes back every later scheduled game on the same rink
// until a game goes in_progress/final (the rink caught up). The cascade is
// per rink PER DAY — overnight the rink resets, so a Friday delay never
// touches Saturday or Sunday games.
export function applyDelayCascade(gamesList: any[]) {
  const rinkDelays: Record<string, number> = {}; // rink|day -> accumulated delay minutes

  return gamesList.map((g: any) => {
    const rinkKey = `${g.rink_id || 'unknown'}|${String(g.start_time || '').slice(0, 10)}`;

    // Delay inherited from earlier games on this rink (excludes this game's own delay)
    const inherited = rinkDelays[rinkKey] || 0;
    const own = g.delay_minutes > 0 ? g.delay_minutes : 0;

    let effectiveDelay: number;
    let reportedCascade: number;
    if (own > 0) {
      // A delay set directly on a game is authoritative for the rink from this
      // point on: it can REDUCE the running delay, not only raise it. (A rink
      // that catches up from 30 to 10 must show 10 — max() kept it at 30.)
      rinkDelays[rinkKey] = own;
      effectiveDelay = own;
      // Report 0 so clients that take max(own, cascaded) show the director's number
      reportedCascade = 0;
    } else if (g.delay_status === 'on_time') {
      // Explicitly marked on time: clears the cascade for this and later games
      rinkDelays[rinkKey] = 0;
      effectiveDelay = 0;
      reportedCascade = 0;
    } else {
      effectiveDelay = inherited;
      reportedCascade = inherited;
      // A game that starts or finishes without its own delay means the rink caught up
      if (g.status === 'final' || g.status === 'in_progress') {
        rinkDelays[rinkKey] = 0;
      }
    }

    let adjustedStartTime = g.start_time;
    if (effectiveDelay > 0 && (g.status === 'scheduled' || g.status === 'warmup')) {
      const original = new Date(g.start_time);
      original.setMinutes(original.getMinutes() + effectiveDelay);
      adjustedStartTime = original.toISOString();
    }

    return {
      ...g,
      cascaded_delay_minutes: reportedCascade,
      adjusted_start_time: adjustedStartTime,
    };
  });
}

// ==========================================
// ADMIN: Set game delay status
// ==========================================
scoringRoutes.put('/games/:gameId/delay', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  delayStatus: z.enum(['delayed', 'on_time']).nullable(),
  delayReason: z.string().optional().nullable(),
  delayMinutes: z.number().min(0).optional(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { delayStatus, delayReason, delayMinutes } = c.req.valid('json');
  const db = c.env.DB;

  try {
    const game = await db.prepare('SELECT id FROM games WHERE id = ?').bind(gameId).first();
    if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

    const updates: string[] = ["updated_at = datetime('now')"];
    const params: any[] = [];

    // Update delay_status column
    updates.push('delay_status = ?');
    params.push(delayStatus || null);

    // Update delay_reason column
    updates.push('delay_reason = ?');
    params.push(delayReason || null);

    // Update legacy delay_note with the reason too
    updates.push('delay_note = ?');
    params.push(delayReason || null);

    // Update delay_minutes if provided
    if (delayMinutes !== undefined) {
      updates.push('delay_minutes = ?');
      params.push(delayMinutes);
    } else if (delayStatus === 'delayed') {
      // Default to 15 min delay if not specified
      updates.push('delay_minutes = ?');
      params.push(15);
    } else if (!delayStatus || delayStatus === 'on_time') {
      updates.push('delay_minutes = ?');
      params.push(0);
    }

    // games.status has a CHECK constraint without 'delayed' — writing it rolls back
    // the whole UPDATE. The delay lives in delay_status/delay_minutes only.

    params.push(gameId);
    await db.prepare(`UPDATE games SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();

    keepAlive(c, notifyGameDelayPush(db, gameId));
        // Everyone following either team hears about it
    keepAlive(c, import('../lib/push').then(pm => pm.notifyGameChangedPush(
      db, gameId, delayStatus === 'delayed' ? 'delayed' : 'on_time',
      { minutes: delayMinutes ?? null, reason: delayReason ?? null }
    )).catch(() => {}));

    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to update delay' }, 500);
  }
});

// ==========================================
// ADMIN: Set game locker rooms (direct column update)
// ==========================================
scoringRoutes.put('/games/:gameId/locker-rooms', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  homeLockerRoom: z.string().optional().nullable(),
  awayLockerRoom: z.string().optional().nullable(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { homeLockerRoom, awayLockerRoom } = c.req.valid('json');
  const db = c.env.DB;

  try {
    const game = await db.prepare('SELECT id FROM games WHERE id = ?').bind(gameId).first();
    if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

    await db.prepare(`
      UPDATE games SET home_locker_room = ?, away_locker_room = ?, updated_at = datetime('now')
      WHERE id = ?
    `).bind(homeLockerRoom || null, awayLockerRoom || null, gameId).run();

    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to update locker rooms' }, 500);
  }
});

// ==========================================
// COACH CONTEST: Submit a contest via text link
// ==========================================
scoringRoutes.post('/games/:gameId/contest', zValidator('json', z.object({
  teamId: z.string(),
  coachPhone: z.string(),
  coachName: z.string().optional(),
  reason: z.string().min(1),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { teamId, coachPhone, coachName, reason } = c.req.valid('json');
  const db = c.env.DB;

  try {
    const id = crypto.randomUUID().replace(/-/g, '');
    await db.prepare(`
      INSERT INTO game_contests (id, game_id, team_id, coach_phone, coach_name, reason)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(id, gameId, teamId, coachPhone, coachName || null, reason).run();

    // Flag the game as contested
    await db.prepare("UPDATE games SET notes = COALESCE(notes || ' | ', '') || 'CONTESTED', updated_at = datetime('now') WHERE id = ?").bind(gameId).run();

    return c.json({ success: true, data: { id } }, 201);
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to submit contest' }, 500);
  }
});

// ==========================================
// ADMIN: Get all contests (for dashboard)
// ==========================================
scoringRoutes.get('/contests', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const { status, event_id } = c.req.query();

  let query = `
    SELECT gc.*,
      g.game_number, g.home_score, g.away_score, g.start_time,
      COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name,
      ct.name as contest_team_name,
      ed.age_group, ed.division_level,
      e.name as event_name
    FROM game_contests gc
    JOIN games g ON g.id = gc.game_id
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN teams ct ON ct.id = gc.team_id
    LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
    LEFT JOIN events e ON e.id = g.event_id
    WHERE 1=1
  `;
  const params: string[] = [];

  if (status) { query += ' AND gc.status = ?'; params.push(status); }
  if (event_id) { query += ' AND g.event_id = ?'; params.push(event_id); }

  query += ' ORDER BY gc.created_at DESC';
  const result = params.length > 0
    ? await db.prepare(query).bind(...params).all()
    : await db.prepare(query).all();

  return c.json({ success: true, data: result.results });
});

// ==========================================
// ADMIN: Resolve a contest
// ==========================================
scoringRoutes.put('/contests/:contestId', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  status: z.enum(['reviewed', 'resolved', 'dismissed']),
  adminNotes: z.string().optional(),
})), async (c) => {
  const contestId = c.req.param('contestId');
  const { status, adminNotes } = c.req.valid('json');
  const user = c.get('user') as any;
  const db = c.env.DB;

  await db.prepare(`
    UPDATE game_contests
    SET status = ?, admin_notes = ?, resolved_by = ?, resolved_at = datetime('now'), updated_at = datetime('now')
    WHERE id = ?
  `).bind(status, adminNotes || null, user.id, contestId).run();

  return c.json({ success: true });
});

// ==========================================
// DIRECTOR: Edit game score directly
// ==========================================
scoringRoutes.put('/games/:gameId/score', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  homeScore: z.number().min(0),
  awayScore: z.number().min(0),
  status: z.enum(['scheduled', 'in_progress', 'intermission', 'final']).optional(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { homeScore, awayScore, status } = c.req.valid('json');
  const db = c.env.DB;

  try {
    const game = await db.prepare('SELECT id FROM games WHERE id = ?').bind(gameId).first();
    if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

    let query = `UPDATE games SET home_score = ?, away_score = ?, updated_at = datetime('now')`;
    const params: (string | number)[] = [homeScore, awayScore];
    if (status) {
      query += `, status = ?`;
      params.push(status);
    }
    query += ` WHERE id = ?`;
    params.push(gameId);

    await db.prepare(query).bind(...params).run();

    // If status changed to final, notify coaches and advance brackets.
    // Score corrections on already-final games also re-run resolution so
    // seeding stays right (only fills empty slots / unstarted games).
    if (status === 'final') {
      keepAlive(c, notifyCoachesOnFinal(db, c.env, gameId));
      keepAlive(c, notifyGameFinalPush(db, gameId));
      // Scoresheet push fires at referee sign-off, not at final
      keepAlive(c, autoAssignThreeStars(db, gameId).then(() => notifyThreeStarsPush(db, gameId)));
    }
    keepAlive(c, db.prepare('SELECT event_id FROM games WHERE id = ?').bind(gameId).first<any>()
      .then((g: any) => g && resolveBracketGames(db, g.event_id)));

    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to update score' }, 500);
  }
});

// ==========================================
// DIRECTOR: Get all games for an event (with scores, for director dashboard)
// ==========================================
scoringRoutes.get('/events/:eventId/director-games', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;

  const games = await db.prepare(`
    SELECT g.id, g.game_number, g.start_time, g.status, g.home_score, g.away_score,
      g.period, g.game_type, g.home_team_id, g.away_team_id, g.rink_id,
      g.delay_status, g.delay_minutes, g.delay_reason,
      EXISTS(SELECT 1 FROM game_checkins gch WHERE gch.game_id = g.id AND gch.team_id = g.home_team_id) as home_checked_in,
      EXISTS(SELECT 1 FROM game_checkins gca WHERE gca.game_id = g.id AND gca.team_id = g.away_team_id) as away_checked_in,
      COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name,
      ht.logo_url as home_team_logo, at2.logo_url as away_team_logo,
      vr.name as rink_name, v.name as venue_name, ed.age_group, ed.division_level
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
    LEFT JOIN venues v ON v.id = g.venue_id
    LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
    WHERE g.event_id = ?
    ORDER BY g.start_time ASC, g.game_number ASC
  `).bind(eventId).all();

  // Directors need to see the trickle-down too: a delay on one game pushes
  // back every later game on that rink (cascaded_delay_minutes)
  return c.json({ success: true, data: applyDelayCascade((games.results || []) as any[]) });
});

// ==========================================
// PUBLIC: Full Game Sheet (all data for score sheet display)
// ==========================================
scoringRoutes.get('/games/:gameId/sheet', async (c) => {
  const gameId = c.req.param('gameId');
  const db = c.env.DB;

  // Game info
  const game = await db.prepare(`
    SELECT g.*,
      COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, ht.logo_url as home_team_logo,
      COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name, at2.logo_url as away_team_logo,
      vr.name as rink_name, v.name as venue_name,
      ed.age_group, ed.division_level, ed.game_format, ed.period_length_minutes as div_period_length,
      e.name as event_name, e.season
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
    LEFT JOIN venues v ON v.id = g.venue_id
    LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
    LEFT JOIN events e ON e.id = g.event_id
    WHERE g.id = ?
  `).bind(gameId).first();

  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

  // Scoresheets are coach/manager/staff-only - not for every team follower
  const sheetAccess = await verifySheetReadAccess(c, game as any);
  if (!sheetAccess.ok) {
    return c.json({ success: false, error: sheetAccess.error }, (sheetAccess.status || 403) as any);
  }
  // Coaches/managers/staff get a share link to send to players and families
  let shareUrl: string | null = null;
  if (sheetAccess.canShare) {
    let token = (game as any).share_token as string | null;
    if (!token) {
      token = crypto.randomUUID().replace(/-/g, '');
      await db.prepare('UPDATE games SET share_token = ? WHERE id = ?').bind(token, gameId).run();
    }
    shareUrl = `https://ultimatetournaments.com/scores/game?gameId=${gameId}&share=${token}`;
  }

  // Fetch all related data in parallel
  const [events, shots, lineups, threeStars, goalieStats, shootout, periodScores, notes, coaches, officials, officialSignoffs] = await Promise.all([
    db.prepare(`SELECT * FROM game_events WHERE game_id = ? ORDER BY period ASC, (CAST(substr(COALESCE(game_time,'0:0'), 1, instr(COALESCE(game_time,'0:0'), ':') - 1) AS INTEGER) * 60 + CAST(substr(COALESCE(game_time,'0:0'), instr(COALESCE(game_time,'0:0'), ':') + 1) AS INTEGER)) DESC, created_at ASC`).bind(gameId).all(),
    db.prepare(`SELECT * FROM game_shots WHERE game_id = ? ORDER BY period ASC`).bind(gameId).all(),
    db.prepare(`
      SELECT gl.*, p.first_name, p.last_name, p.position as player_position
      FROM game_lineups gl
      LEFT JOIN players p ON p.id = gl.player_id
      WHERE gl.game_id = ?
      ORDER BY gl.team_id, gl.position ASC, CAST(gl.jersey_number AS INTEGER) ASC
    `).bind(gameId).all(),
    db.prepare(`SELECT * FROM game_three_stars WHERE game_id = ? ORDER BY star_number ASC`).bind(gameId).all(),
    db.prepare(`SELECT * FROM goalie_game_stats WHERE game_id = ? ORDER BY team_id, is_starter DESC`).bind(gameId).all(),
    db.prepare(`SELECT * FROM shootout_rounds WHERE game_id = ? ORDER BY sequence_order ASC`).bind(gameId).all(),
    db.prepare(`SELECT * FROM game_period_scores WHERE game_id = ? ORDER BY team_id, period ASC`).bind(gameId).all(),
    db.prepare(`SELECT * FROM game_notes WHERE game_id = ? ORDER BY period ASC, created_at ASC`).bind(gameId).all(),
    db.prepare(`SELECT * FROM game_coaches WHERE game_id = ? ORDER BY team_id, role ASC`).bind(gameId).all(),
    db.prepare(`SELECT * FROM game_officials WHERE game_id = ? ORDER BY role ASC`).bind(gameId).all(),
    db.prepare(`SELECT id, name, usa_hockey_number, signed_at FROM game_official_signoffs WHERE game_id = ? ORDER BY signed_at ASC, name ASC`).bind(gameId).all(),
  ]);

  // Separate events by type
  const goals = (events.results || []).filter((e: any) => e.event_type === 'goal');
  const penalties = (events.results || []).filter((e: any) => e.event_type === 'penalty');
  // Misconduct notation: admin-flagged penalty types get marked on the sheet
  try {
    const misRows = (await db.prepare('SELECT name FROM penalty_catalog WHERE is_misconduct = 1').all()).results || [];
    const misNames = new Set((misRows as any[]).map(r => String(r.name).toLowerCase()));
    for (const pe of penalties) {
      pe.is_misconduct = misNames.has(String(pe.penalty_type || '').toLowerCase()) || (pe.penalty_minutes || 0) >= 10 ? 1 : 0;
    }
  } catch {}

  // Split lineups by team
  const homeLineup = (lineups.results || []).filter((l: any) => l.team_id === (game as any).home_team_id);
  const awayLineup = (lineups.results || []).filter((l: any) => l.team_id === (game as any).away_team_id);

  return c.json({
    success: true,
    data: {
      game,
      share_url: shareUrl,
      goals,
      penalties,
      allEvents: events.results,
      shots: shots.results,
      homeLineup,
      awayLineup,
      threeStars: threeStars.results,
      goalieStats: goalieStats.results,
      shootout: shootout.results,
      periodScores: periodScores.results,
      notes: notes.results,
      coaches: coaches.results,
      officials: officials.results,
      officialSignoffs: officialSignoffs.results,
    },
  });
});

// ==========================================
// Email the scoresheet to the signed-in coach/manager so they can
// print or forward it from their mail app
// ==========================================
scoringRoutes.post('/games/:gameId/sheet/email', authMiddleware, async (c) => {
  const gameId = c.req.param('gameId');
  const db = c.env.DB;
  const user = c.get('user') as any;
  if (!user?.email) return c.json({ success: false, error: 'No email on your account' }, 400);

  const game = await db.prepare(`
    SELECT g.*,
      COALESCE(ht.schedule_name, ht.name, g.home_placeholder, 'Home') as home_team_name,
      COALESCE(at2.schedule_name, at2.name, g.away_placeholder, 'Away') as away_team_name,
      vr.name as rink_name, v.name as venue_name,
      ed.age_group, ed.division_level,
      e.name as event_name
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
    LEFT JOIN venues v ON v.id = g.venue_id
    LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
    LEFT JOIN events e ON e.id = g.event_id
    WHERE g.id = ?
  `).bind(gameId).first<any>();
  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

  const sheetAccess = await verifySheetReadAccess(c, game);
  if (!sheetAccess.ok) {
    return c.json({ success: false, error: sheetAccess.error }, (sheetAccess.status || 403) as any);
  }

  let token = game.share_token as string | null;
  if (!token) {
    token = crypto.randomUUID().replace(/-/g, '');
    await db.prepare('UPDATE games SET share_token = ? WHERE id = ?').bind(token, gameId).run();
  }
  const sheetUrl = `https://ultimatetournaments.com/scores/game?gameId=${gameId}&share=${token}`;

  const events = (await db.prepare(
    `SELECT * FROM game_events WHERE game_id = ? ORDER BY period ASC, (CAST(substr(COALESCE(game_time,'0:0'), 1, instr(COALESCE(game_time,'0:0'), ':') - 1) AS INTEGER) * 60 + CAST(substr(COALESCE(game_time,'0:0'), instr(COALESCE(game_time,'0:0'), ':') + 1) AS INTEGER)) DESC, created_at ASC`
  ).bind(gameId).all()).results || [];
  const goals = events.filter((e: any) => e.event_type === 'goal');
  const penalties = events.filter((e: any) => e.event_type === 'penalty');
  const teamName = (tid: string) => tid === game.home_team_id ? game.home_team_name : tid === game.away_team_id ? game.away_team_name : '';
  const perLabel = (p: number) => p >= 4 ? 'OT' : `P${p}`;
  const esc = (x: any) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const strengthOf = (gl: any): string => {
    const d = String(gl.details || '').toUpperCase();
    if (d === 'PP' || d === 'SH' || d === 'EN') return d;
    return String(gl.goalie_jersey || '').toUpperCase() === 'EN' ? 'EN' : '';
  };
  const goalRows = goals.map((gl: any) =>
    `<tr><td style="padding:4px 8px;border-bottom:1px solid #e5e9f0;">${perLabel(gl.period)}${gl.game_time ? ' ' + esc(gl.game_time) : ''}</td><td style="padding:4px 8px;border-bottom:1px solid #e5e9f0;">#${esc(gl.jersey_number || '?')}${gl.assist1_jersey ? ` (A: #${esc(gl.assist1_jersey)}${gl.assist2_jersey ? ', #' + esc(gl.assist2_jersey) : ''})` : ''}${strengthOf(gl) ? ` <b>${strengthOf(gl)}</b>` : ''}</td><td style="padding:4px 8px;border-bottom:1px solid #e5e9f0;">${esc(teamName(gl.team_id))}</td></tr>`
  ).join('');
  const penLen = (pn: any) => { if (pn.details === 'match') return 'Match'; const s = Math.round((Number(pn.penalty_minutes) || 2) * 60); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const penRows = penalties.map((pn: any) =>
    `<tr><td style="padding:4px 8px;border-bottom:1px solid #e5e9f0;">${perLabel(pn.period)}${pn.game_time ? ' ' + esc(pn.game_time) : ''}</td><td style="padding:4px 8px;border-bottom:1px solid #e5e9f0;">${pn.jersey_number === 'COACH' ? 'Coach' : '#' + esc(pn.jersey_number || '?')} ${esc(pn.penalty_type || '')} (${penLen(pn)}${pn.penalty_end_time ? `, out ${esc(pn.penalty_end_time)}` : ''})</td><td style="padding:4px 8px;border-bottom:1px solid #e5e9f0;">${esc(teamName(pn.team_id))}</td></tr>`
  ).join('');

  const statusLine = game.status === 'final'
    ? `FINAL${game.is_shootout ? ' - SO' : game.is_overtime ? ' - OT' : ''}` : String(game.status || '').toUpperCase();
  const division = [game.age_group, game.division_level].filter(Boolean).join(' ');
  const where = [game.venue_name, game.rink_name].filter(Boolean).join(' - ');
  const subject = `Scoresheet: ${game.home_team_name} ${game.home_score ?? 0} - ${game.away_score ?? 0} ${game.away_team_name}`;
  const html = `
<div style="font-family:Arial,Helvetica,sans-serif;color:#0a2540;max-width:640px;margin:0 auto;">
  <div style="background:#003e79;color:#fff;padding:16px 20px;border-radius:10px 10px 0 0;">
    <div style="font-size:12px;letter-spacing:1px;opacity:.8;">OFFICIAL SCORESHEET - ${esc(game.event_name)}</div>
    <div style="font-size:19px;font-weight:bold;margin-top:6px;">${esc(game.home_team_name)} ${game.home_score ?? 0} - ${game.away_score ?? 0} ${esc(game.away_team_name)}</div>
    <div style="font-size:12px;margin-top:4px;opacity:.85;">${esc(statusLine)}${division ? ' · ' + esc(division) : ''}${where ? ' · ' + esc(where) : ''}</div>
  </div>
  <div style="border:1px solid #e5e9f0;border-top:0;padding:16px 20px;border-radius:0 0 10px 10px;">
    <div style="font-size:13px;font-weight:bold;letter-spacing:1px;margin:4px 0 6px;">GOALS (${goals.length})</div>
    <table style="width:100%;border-collapse:collapse;font-size:13px;">${goalRows || '<tr><td style="padding:4px 8px;color:#6b7a90;">No goals recorded</td></tr>'}</table>
    <div style="font-size:13px;font-weight:bold;letter-spacing:1px;margin:16px 0 6px;">PENALTIES (${penalties.length})</div>
    <table style="width:100%;border-collapse:collapse;font-size:13px;">${penRows || '<tr><td style="padding:4px 8px;color:#6b7a90;">No penalties recorded</td></tr>'}</table>
    <div style="text-align:center;margin:22px 0 8px;">
      <a href="${sheetUrl}" style="background:#003e79;color:#fff;text-decoration:none;padding:11px 26px;border-radius:8px;font-size:14px;font-weight:bold;display:inline-block;">View Full Scoresheet</a>
    </div>
    <div style="font-size:11px;color:#6b7a90;text-align:center;">Open the full scoresheet in a browser and use your browser's Print option for the complete sheet with lineups and signatures. You can also print or forward this email directly.</div>
  </div>
</div>`;

  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${c.env.RESEND_API}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Ultimate Hockey Tournaments <info@ultimatetournaments.com>',
        to: [user.email],
        subject,
        html,
      }),
    });
    if (!resp.ok) return c.json({ success: false, error: 'Email send failed' }, 500);
  } catch {
    return c.json({ success: false, error: 'Email send failed' }, 500);
  }
  return c.json({ success: true, data: { sentTo: user.email } });
});

// ==========================================
// Coach correction from the scoresheet: pick a goal/penalty line and the
// right player. Structured (one field, one jersey), auto-applied, audited,
// and staff get an email per correction.
// ==========================================
scoringRoutes.post('/games/:gameId/sheet/correct', authMiddleware, zValidator('json', z.object({
  eventId: z.string().min(1),
  field: z.enum(['scorer', 'assist1', 'assist2', 'player']),
  jerseyNumber: z.string().max(3).regex(/^[0-9]*$/, 'Jersey must be a number'),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { eventId, field, jerseyNumber } = c.req.valid('json');
  const db = c.env.DB;
  const user = c.get('user') as any;

  const game = await db.prepare(`
    SELECT g.id, g.status, g.game_number, g.event_id, g.home_team_id, g.away_team_id,
      COALESCE(ht.schedule_name, ht.name, 'Home') as home_name,
      COALESCE(at2.schedule_name, at2.name, 'Away') as away_name,
      e.name as event_name
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN events e ON e.id = g.event_id
    WHERE g.id = ?
  `).bind(gameId).first<any>();
  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

  const ev = await db.prepare("SELECT * FROM game_events WHERE id = ? AND game_id = ? AND event_type IN ('goal', 'penalty')")
    .bind(eventId, gameId).first<any>();
  if (!ev) return c.json({ success: false, error: 'That line was not found on this scoresheet' }, 404);
  if (ev.event_type === 'penalty' && field !== 'player') {
    return c.json({ success: false, error: 'Only the penalized player can be changed on a penalty' }, 400);
  }
  if (ev.event_type === 'goal' && field === 'player') {
    return c.json({ success: false, error: 'Pick scorer or an assist for a goal' }, 400);
  }
  if ((field === 'scorer' || field === 'player') && !jerseyNumber) {
    return c.json({ success: false, error: 'Pick the correct player' }, 400);
  }

  // Coach/manager of the team on that line (or site staff)
  const roles: string[] = user?.roles || [];
  let allowed = roles.includes('admin') || roles.includes('director');
  if (!allowed && ev.team_id) {
    const row = await db.prepare(`
      SELECT 1 as x FROM team_coaches WHERE team_id = ?1 AND user_id = ?2
      UNION SELECT 1 FROM team_managers WHERE team_id = ?1 AND user_id = ?2
    `).bind(ev.team_id, user.id).first();
    allowed = !!row;
  }
  if (!allowed) return c.json({ success: false, error: "Only that team's coaches and managers can correct this line" }, 403);

  // Penalty edits from coaches are never auto-applied (Johnny approves
  // them on the event's admin page) - older app builds land here too
  if (ev.event_type === 'penalty' && !(roles.includes('admin') || roles.includes('director'))) {
    const dup = await db.prepare(
      "SELECT id FROM penalty_change_requests WHERE game_event_id = ? AND change_type = 'player' AND status = 'pending'"
    ).bind(eventId).first();
    if (!dup) {
      await db.prepare(`
        INSERT INTO penalty_change_requests (id, game_id, game_event_id, event_id, team_id, change_type, old_value, new_value, requested_by, requested_email, status)
        VALUES (?, ?, ?, ?, ?, 'player', ?, ?, ?, ?, 'pending')
      `).bind(crypto.randomUUID().replace(/-/g, ''), gameId, eventId, game.event_id, ev.team_id || null,
        ev.jersey_number || null, jerseyNumber || null, user.id, user.email || null).run();
      const tn = ev.team_id === game.home_team_id ? game.home_name : game.away_name;
      keepAlive(c, fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${c.env.RESEND_API}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: 'Ultimate Hockey Tournaments <info@ultimatetournaments.com>',
          to: ['johnny@ultimatetournaments.com', 'john@ultimatetournaments.com'],
          subject: `[APPROVAL NEEDED] Penalty change - Game #${game.game_number} ${tn}`,
          html: `<pre style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap;">${game.event_name} - Game #${game.game_number} (${game.home_name} vs ${game.away_name})\n${tn}: P${ev.period ?? '?'} ${ev.penalty_type || 'Penalty'} - penalized player change from #${ev.jersey_number || '?'} to #${jerseyNumber}\nRequested by ${user.email || user.id}\n\nNOT applied yet. Approve or reject it on the event's admin page:\nhttps://ultimatetournaments.com/admin/events?event=${game.event_id}</pre>`,
        }),
      }).catch(() => {}));
    }
    return c.json({ success: true, data: { pending: true } });
  }

  const col = field === 'assist1' ? 'assist1_jersey' : field === 'assist2' ? 'assist2_jersey' : 'jersey_number';
  const oldVal = ev[col] || null;
  const newVal = jerseyNumber || null;
  if (oldVal === newVal) return c.json({ success: true, data: { unchanged: true } });

  await db.prepare(`UPDATE game_events SET ${col} = ? WHERE id = ?`).bind(newVal, eventId).run();

  // Keep Three Stars honest when the scorer/penalized player changes
  if (col === 'jersey_number' && oldVal && newVal && ev.team_id) {
    const named = await db.prepare(`
      SELECT p.first_name, p.last_name FROM game_lineups gl
      LEFT JOIN players p ON p.id = gl.player_id
      WHERE gl.game_id = ? AND gl.team_id = ? AND gl.jersey_number = ?
    `).bind(gameId, ev.team_id, newVal).first<any>();
    const newName = named?.first_name ? `${named.first_name} ${named.last_name}` : `#${newVal}`;
    await db.prepare('UPDATE game_three_stars SET jersey_number = ?, player_name = ? WHERE game_id = ? AND team_id = ? AND jersey_number = ?')
      .bind(newVal, newName, gameId, ev.team_id, oldVal).run().catch(() => {});
  }

  await db.prepare("CREATE TABLE IF NOT EXISTS sheet_corrections (id TEXT PRIMARY KEY, game_id TEXT NOT NULL, event_id TEXT NOT NULL, field TEXT NOT NULL, old_value TEXT, new_value TEXT, requested_by TEXT, requested_email TEXT, created_at TEXT DEFAULT (datetime('now')))").run();
  await db.prepare('INSERT INTO sheet_corrections (id, game_id, event_id, field, old_value, new_value, requested_by, requested_email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID().replace(/-/g, ''), gameId, eventId, field, oldVal, newVal, user.id, user.email || null).run();

  // One-line staff email so every applied correction is visible
  const lineDesc = ev.event_type === 'goal'
    ? `Goal P${ev.period ?? '?'} ${ev.game_time || ''}`.trim()
    : `Penalty P${ev.period ?? '?'} ${ev.penalty_type || ''}`.trim();
  const fieldLabel = field === 'scorer' ? 'scorer' : field === 'player' ? 'penalized player' : field === 'assist1' ? '1st assist' : '2nd assist';
  const teamName = ev.team_id === game.home_team_id ? game.home_name : game.away_name;
  const body = `${game.event_name} - Game #${game.game_number} (${game.home_name} vs ${game.away_name})\n${teamName}: ${lineDesc} - ${fieldLabel} changed from ${oldVal ? '#' + oldVal : 'none'} to ${newVal ? '#' + newVal : 'none'}\nRequested by ${user.email || user.id} and auto-applied.`;
  keepAlive(c, fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${c.env.RESEND_API}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Ultimate Hockey Tournaments <info@ultimatetournaments.com>',
      to: ['johnny@ultimatetournaments.com', 'john@ultimatetournaments.com'],
      subject: `[Scoresheet correction] Game #${game.game_number} - ${teamName}`,
      html: `<pre style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap;">${body}</pre>`,
    }),
  }).catch(() => {}));

  return c.json({ success: true, data: { field, old: oldVal, new: newVal } });
});

// ==========================================
// Penalty change requests: coaches can ask for any penalty fix (player,
// penalty type, minutes, or removal) but NOTHING applies until staff
// approves it on the event's admin Overview. Admin/director requests
// apply immediately. Johnny is emailed on every new request.
// ==========================================

async function applyPenaltyChange(db: any, req: any): Promise<string> {
  const ev = await db.prepare("SELECT * FROM game_events WHERE id = ? AND event_type = 'penalty'").bind(req.game_event_id).first<any>();
  if (!ev) return 'That penalty line no longer exists';
  if (req.change_type === 'remove') {
    await db.prepare('DELETE FROM game_events WHERE id = ?').bind(req.game_event_id).run();
  } else if (req.change_type === 'player') {
    await db.prepare('UPDATE game_events SET jersey_number = ? WHERE id = ?').bind(req.new_value || null, req.game_event_id).run();
  } else if (req.change_type === 'penalty_type') {
    await db.prepare('UPDATE game_events SET penalty_type = ? WHERE id = ?').bind(req.new_value || null, req.game_event_id).run();
  } else if (req.change_type === 'minutes') {
    await db.prepare('UPDATE game_events SET penalty_minutes = ? WHERE id = ?').bind(parseFloat(req.new_value) || null, req.game_event_id).run();
  }
  // Audit trail alongside the auto-applied goal corrections
  await db.prepare('INSERT INTO sheet_corrections (id, game_id, event_id, field, old_value, new_value, requested_by, requested_email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID().replace(/-/g, ''), req.game_id, req.game_event_id, `penalty_${req.change_type}`, req.old_value, req.new_value, req.requested_by, req.requested_email).run().catch(() => {});
  return '';
}

function penaltyLineDesc(ev: any): string {
  return `P${ev.period ?? '?'} ${ev.game_time || ''} - ${ev.penalty_type || 'Penalty'} (${ev.penalty_minutes ?? '?'} min) on #${ev.jersey_number || '?'}`.trim();
}

scoringRoutes.post('/games/:gameId/sheet/penalty-request', authMiddleware, zValidator('json', z.object({
  gameEventId: z.string().min(1),
  changeType: z.enum(['player', 'penalty_type', 'minutes', 'remove']),
  newValue: z.string().max(80).optional(),
  note: z.string().max(400).optional(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { gameEventId, changeType, newValue, note } = c.req.valid('json');
  const db = c.env.DB;
  const user = c.get('user') as any;

  const game = await db.prepare(`
    SELECT g.id, g.game_number, g.event_id, g.home_team_id, g.away_team_id,
      COALESCE(ht.schedule_name, ht.name, 'Home') as home_name,
      COALESCE(at2.schedule_name, at2.name, 'Away') as away_name,
      e.name as event_name, e.slug as event_slug
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN events e ON e.id = g.event_id
    WHERE g.id = ?
  `).bind(gameId).first<any>();
  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

  const ev = await db.prepare("SELECT * FROM game_events WHERE id = ? AND game_id = ? AND event_type = 'penalty'")
    .bind(gameEventId, gameId).first<any>();
  if (!ev) return c.json({ success: false, error: 'That penalty was not found on this scoresheet' }, 404);
  if (changeType !== 'remove' && !(newValue || '').trim()) {
    return c.json({ success: false, error: 'Pick the correct value for the change' }, 400);
  }

  const roles: string[] = user?.roles || [];
  const isStaff = roles.includes('admin') || roles.includes('director');
  if (!isStaff && ev.team_id) {
    const row = await db.prepare(`
      SELECT 1 as x FROM team_coaches WHERE team_id = ?1 AND user_id = ?2
      UNION SELECT 1 FROM team_managers WHERE team_id = ?1 AND user_id = ?2
    `).bind(ev.team_id, user.id).first();
    if (!row) return c.json({ success: false, error: "Only that team's coaches and managers can request this change" }, 403);
  }

  const oldValue = changeType === 'player' ? (ev.jersey_number || null)
    : changeType === 'penalty_type' ? (ev.penalty_type || null)
    : changeType === 'minutes' ? (ev.penalty_minutes != null ? String(ev.penalty_minutes) : null)
    : penaltyLineDesc(ev);
  const newVal = changeType === 'remove' ? null : (newValue || '').trim();
  if (changeType !== 'remove' && String(oldValue || '') === String(newVal || '')) {
    return c.json({ success: true, data: { unchanged: true } });
  }

  // Don't stack identical pending requests
  const dup = await db.prepare(
    "SELECT id FROM penalty_change_requests WHERE game_event_id = ? AND change_type = ? AND status = 'pending'"
  ).bind(gameEventId, changeType).first();
  if (dup) return c.json({ success: true, data: { pending: true, duplicate: true } });

  const reqRow = {
    id: crypto.randomUUID().replace(/-/g, ''),
    game_id: gameId, game_event_id: gameEventId, event_id: game.event_id, team_id: ev.team_id || null,
    change_type: changeType, old_value: oldValue, new_value: newVal, note: (note || '').trim() || null,
    requested_by: user.id, requested_email: user.email || null,
  };
  await db.prepare(`
    INSERT INTO penalty_change_requests (id, game_id, game_event_id, event_id, team_id, change_type, old_value, new_value, note, requested_by, requested_email, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(reqRow.id, reqRow.game_id, reqRow.game_event_id, reqRow.event_id, reqRow.team_id, reqRow.change_type,
    reqRow.old_value, reqRow.new_value, reqRow.note, reqRow.requested_by, reqRow.requested_email,
    isStaff ? 'approved' : 'pending').run();

  const teamName = ev.team_id === game.home_team_id ? game.home_name : game.away_name;
  const changeLabel = changeType === 'player' ? `penalized player: #${oldValue || '?'} to #${newVal}`
    : changeType === 'penalty_type' ? `penalty: ${oldValue || '?'} to ${newVal}`
    : changeType === 'minutes' ? `minutes: ${oldValue || '?'} to ${newVal}`
    : 'REMOVE this penalty entirely';

  if (isStaff) {
    // Staff changes apply on the spot, same as before
    await db.prepare("UPDATE penalty_change_requests SET decided_by = ?, decided_at = datetime('now') WHERE id = ?").bind(user.id, reqRow.id).run();
    const err = await applyPenaltyChange(db, reqRow);
    if (err) return c.json({ success: false, error: err }, 400);
    return c.json({ success: true, data: { applied: true } });
  }

  const body = `${game.event_name} - Game #${game.game_number} (${game.home_name} vs ${game.away_name})
${teamName}: ${penaltyLineDesc(ev)}
Requested change - ${changeLabel}${reqRow.note ? `\nCoach's note: ${reqRow.note}` : ''}
Requested by ${user.email || user.id}

NOT applied yet. Approve or reject it on the event's admin page:
https://ultimatetournaments.com/admin/events?event=${game.event_id}`;
  keepAlive(c, fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${c.env.RESEND_API}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Ultimate Hockey Tournaments <info@ultimatetournaments.com>',
      to: ['johnny@ultimatetournaments.com', 'john@ultimatetournaments.com'],
      subject: `[APPROVAL NEEDED] Penalty change - Game #${game.game_number} ${teamName}`,
      html: `<pre style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap;">${body}</pre>`,
    }),
  }).catch(() => {}));

  return c.json({ success: true, data: { pending: true } });
});

// Staff: list an event's penalty change requests (pending first)
scoringRoutes.get('/events/:eventId/penalty-requests', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const rows = (await db.prepare(`
    SELECT r.*, g.game_number,
      COALESCE(ht.schedule_name, ht.name, 'Home') as home_name,
      COALESCE(at2.schedule_name, at2.name, 'Away') as away_name,
      COALESCE(t.schedule_name, t.name) as team_name,
      ge.period, ge.game_time, ge.penalty_type, ge.penalty_minutes, ge.jersey_number
    FROM penalty_change_requests r
    JOIN games g ON g.id = r.game_id
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN teams t ON t.id = r.team_id
    LEFT JOIN game_events ge ON ge.id = r.game_event_id
    WHERE r.event_id = ?
    ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC
    LIMIT 100
  `).bind(c.req.param('eventId')).all()).results || [];
  return c.json({ success: true, data: rows });
});

// Staff: approve or reject a request. Approval applies the change.
scoringRoutes.post('/penalty-requests/:id/decide', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  action: z.enum(['approve', 'reject']),
})), async (c) => {
  const db = c.env.DB;
  const user = c.get('user') as any;
  const { action } = c.req.valid('json');
  const req = await db.prepare("SELECT * FROM penalty_change_requests WHERE id = ? AND status = 'pending'").bind(c.req.param('id')).first<any>();
  if (!req) return c.json({ success: false, error: 'Request not found or already decided' }, 404);

  if (action === 'approve') {
    const err = await applyPenaltyChange(db, req);
    if (err) {
      await db.prepare("UPDATE penalty_change_requests SET status = 'rejected', decided_by = ?, decided_at = datetime('now') WHERE id = ?").bind(user.id, req.id).run();
      return c.json({ success: false, error: err }, 400);
    }
  }
  await db.prepare("UPDATE penalty_change_requests SET status = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?")
    .bind(action === 'approve' ? 'approved' : 'rejected', user.id, req.id).run();

  // Tell the requesting coach what happened
  if (req.requested_email) {
    const game = await db.prepare('SELECT game_number FROM games WHERE id = ?').bind(req.game_id).first<any>();
    const what = req.change_type === 'remove' ? 'remove the penalty'
      : `change the ${req.change_type === 'player' ? 'penalized player' : req.change_type === 'penalty_type' ? 'penalty' : 'penalty minutes'} to ${req.new_value}`;
    keepAlive(c, fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${c.env.RESEND_API}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Ultimate Hockey Tournaments <info@ultimatetournaments.com>',
        to: [req.requested_email],
        subject: `Penalty change ${action === 'approve' ? 'approved' : 'not approved'} - Game #${game?.game_number || ''}`,
        html: `<p style="font-family:Arial,sans-serif;font-size:14px;">Your request to ${what} on Game #${game?.game_number || ''} was <b>${action === 'approve' ? 'approved and the scoresheet has been updated' : 'not approved'}</b>. Questions? Just reply to this email.</p>`,
        reply_to: 'johnny@ultimatetournaments.com',
      }),
    }).catch(() => {}));
  }

  return c.json({ success: true, data: { status: action === 'approve' ? 'approved' : 'rejected' } });
});

// ==========================================
// Coach correction: fix the starting goalie after the fact. Flips the
// lineup flag, re-points the starter's goalie stat line, and recomputes
// Three Stars only when the old goalie held one. Audited + staff emailed.
// ==========================================
scoringRoutes.post('/games/:gameId/sheet/goalie', authMiddleware, zValidator('json', z.object({
  teamId: z.string().min(1),
  jerseyNumber: z.string().min(1).max(3).regex(/^[0-9]+$/),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { teamId, jerseyNumber } = c.req.valid('json');
  const db = c.env.DB;
  const user = c.get('user') as any;

  const game = await db.prepare(`
    SELECT g.id, g.game_number, g.event_id, g.home_team_id, g.away_team_id,
      COALESCE(ht.schedule_name, ht.name, 'Home') as home_name,
      COALESCE(at2.schedule_name, at2.name, 'Away') as away_name,
      e.name as event_name
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN events e ON e.id = g.event_id
    WHERE g.id = ?
  `).bind(gameId).first<any>();
  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);
  if (teamId !== game.home_team_id && teamId !== game.away_team_id) {
    return c.json({ success: false, error: 'That team is not on this game' }, 400);
  }

  const roles: string[] = user?.roles || [];
  let allowed = roles.includes('admin') || roles.includes('director');
  if (!allowed) {
    const row = await db.prepare(`
      SELECT 1 as x FROM team_coaches WHERE team_id = ?1 AND user_id = ?2
      UNION SELECT 1 FROM team_managers WHERE team_id = ?1 AND user_id = ?2
    `).bind(teamId, user.id).first();
    allowed = !!row;
  }
  if (!allowed) return c.json({ success: false, error: "Only that team's coaches and managers can change its goalie" }, 403);

  const newRow = await db.prepare(`
    SELECT gl.id, gl.jersey_number, gl.player_id, p.first_name, p.last_name
    FROM game_lineups gl LEFT JOIN players p ON p.id = gl.player_id
    WHERE gl.game_id = ? AND gl.team_id = ? AND gl.jersey_number = ?
  `).bind(gameId, teamId, jerseyNumber).first<any>();
  if (!newRow) return c.json({ success: false, error: `#${jerseyNumber} is not on this game's lineup` }, 404);

  const oldRow = await db.prepare(`
    SELECT gl.jersey_number, gl.player_id, p.first_name, p.last_name
    FROM game_lineups gl LEFT JOIN players p ON p.id = gl.player_id
    WHERE gl.game_id = ? AND gl.team_id = ? AND gl.is_starting_goalie = 1
  `).bind(gameId, teamId).first<any>();
  if (oldRow && String(oldRow.jersey_number) === String(jerseyNumber)) {
    return c.json({ success: true, data: { unchanged: true } });
  }

  await db.prepare('UPDATE game_lineups SET is_starting_goalie = 0 WHERE game_id = ? AND team_id = ?').bind(gameId, teamId).run();
  await db.prepare('UPDATE game_lineups SET is_starting_goalie = 1 WHERE id = ?').bind(newRow.id).run();

  const newName = newRow.first_name ? `${newRow.first_name} ${newRow.last_name}` : `#${jerseyNumber}`;
  // Re-point the starter's goalie stat line - saves/GA belong to whoever
  // was actually in net, which is what the coach is asserting
  await db.prepare(`
    UPDATE goalie_game_stats SET jersey_number = ?, player_name = ?, player_id = ?
    WHERE game_id = ? AND team_id = ? AND is_starter = 1
  `).bind(jerseyNumber, newName, newRow.player_id || null, gameId, teamId).run().catch(() => {});

  // Three Stars: recompute only when the old goalie held a star
  let starsRedone = false;
  if (oldRow) {
    const starHit = await db.prepare('SELECT 1 as x FROM game_three_stars WHERE game_id = ? AND team_id = ? AND jersey_number = ?')
      .bind(gameId, teamId, String(oldRow.jersey_number)).first();
    if (starHit) {
      await db.prepare('DELETE FROM game_three_stars WHERE game_id = ?').bind(gameId).run();
      const { autoAssignThreeStars } = await import('../lib/three-stars');
      await autoAssignThreeStars(db, gameId).catch(() => {});
      starsRedone = true;
    }
  }

  await db.prepare("CREATE TABLE IF NOT EXISTS sheet_corrections (id TEXT PRIMARY KEY, game_id TEXT NOT NULL, event_id TEXT NOT NULL, field TEXT NOT NULL, old_value TEXT, new_value TEXT, requested_by TEXT, requested_email TEXT, created_at TEXT DEFAULT (datetime('now')))").run();
  await db.prepare('INSERT INTO sheet_corrections (id, game_id, event_id, field, old_value, new_value, requested_by, requested_email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID().replace(/-/g, ''), gameId, game.event_id, 'starting_goalie', String(oldRow?.jersey_number || ''), jerseyNumber, user.id, user.email || null).run().catch(() => {});

  const teamName = teamId === game.home_team_id ? game.home_name : game.away_name;
  const body = `${game.event_name} - Game #${game.game_number} (${game.home_name} vs ${game.away_name})\n${teamName}: starting goalie changed from ${oldRow ? '#' + oldRow.jersey_number : 'none'} to #${jerseyNumber} (${newName})${starsRedone ? '\nThree Stars were recomputed because the previous goalie held a star.' : ''}\nRequested by ${user.email || user.id} and auto-applied.`;
  keepAlive(c, fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${c.env.RESEND_API}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Ultimate Hockey Tournaments <info@ultimatetournaments.com>',
      to: ['johnny@ultimatetournaments.com', 'john@ultimatetournaments.com'],
      subject: `[Scoresheet correction] Game #${game.game_number} - ${teamName} starting goalie`,
      html: `<pre style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap;">${body}</pre>`,
    }),
  }).catch(() => {}));

  return c.json({ success: true, data: { old: oldRow?.jersey_number || null, new: jerseyNumber, starsRedone } });
});

// ==========================================
// SCOREKEEPER: Auto-load roster for a game's teams
// ==========================================
scoringRoutes.get('/games/:gameId/roster', async (c) => {
  const gameId = c.req.param('gameId');
  const db = c.env.DB;

  const game = await db.prepare('SELECT home_team_id, away_team_id, event_id FROM games WHERE id = ?').bind(gameId).first<any>();
  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

  // Get active players for both teams
  const homePlayers = await db.prepare(`
    SELECT p.id, p.first_name, p.last_name, p.jersey_number, p.position, p.shoots
    FROM team_players tp
    JOIN players p ON p.id = tp.player_id
    WHERE tp.team_id = ? AND tp.status = 'active'
    ORDER BY CAST(p.jersey_number AS INTEGER) ASC
  `).bind(game.home_team_id).all();

  const awayPlayers = await db.prepare(`
    SELECT p.id, p.first_name, p.last_name, p.jersey_number, p.position, p.shoots
    FROM team_players tp
    JOIN players p ON p.id = tp.player_id
    WHERE tp.team_id = ? AND tp.status = 'active'
    ORDER BY CAST(p.jersey_number AS INTEGER) ASC
  `).bind(game.away_team_id).all();

  // Get coaches for both teams
  const homeCoaches = await db.prepare(`
    SELECT tc.*, u.first_name, u.last_name, u.email
    FROM team_coaches tc
    LEFT JOIN users u ON u.id = tc.user_id
    WHERE tc.team_id = ?
  `).bind(game.home_team_id).all();

  const awayCoaches = await db.prepare(`
    SELECT tc.*, u.first_name, u.last_name, u.email
    FROM team_coaches tc
    LEFT JOIN users u ON u.id = tc.user_id
    WHERE tc.team_id = ?
  `).bind(game.away_team_id).all();

  // Lineups count as loaded only when BOTH sides have rows. A coach doing
  // digital check-in seeds only their own team; if the console treated that
  // as "loaded" it skipped auto-load and the other team's roster came up
  // blank at the scorekeeper table.
  const existingLineups = await db.prepare(`
    SELECT
      SUM(CASE WHEN team_id = ?2 THEN 1 ELSE 0 END) as h,
      SUM(CASE WHEN team_id = ?3 THEN 1 ELSE 0 END) as a
    FROM game_lineups WHERE game_id = ?1
  `).bind(gameId, game.home_team_id || '', game.away_team_id || '').first<any>();
  const homeLoaded = !game.home_team_id || (existingLineups?.h || 0) > 0;
  const awayLoaded = !game.away_team_id || (existingLineups?.a || 0) > 0;

  return c.json({
    success: true,
    data: {
      homePlayers: homePlayers.results,
      awayPlayers: awayPlayers.results,
      homeCoaches: homeCoaches.results,
      awayCoaches: awayCoaches.results,
      lineupsLoaded: homeLoaded && awayLoaded,
    },
  });
});

// ==========================================
// SCOREKEEPER: Load roster into game lineups
// ==========================================
scoringRoutes.post('/games/:gameId/lineups/load', async (c) => {
  const gameId = c.req.param('gameId');
  const db = c.env.DB;

  const access = await verifyGameWriteAccess(c, gameId);
  if (!access.ok) {
    return c.json({ success: false, error: access.error }, (access.status || 401) as any);
  }

  const game = await db.prepare('SELECT home_team_id, away_team_id FROM games WHERE id = ?').bind(gameId).first<any>();
  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

  // One statement per team, not a per-player loop: a loop that dies partway
  // leaves a partial lineup that reads as a short bench at the console
  let loaded = 0;
  for (const teamId of [game.home_team_id, game.away_team_id]) {
    if (!teamId) continue;
    const res = await db.prepare(`
      INSERT OR IGNORE INTO game_lineups (id, game_id, team_id, player_id, jersey_number, position, is_starter)
      SELECT lower(hex(randomblob(16))), ?1, ?2, p.id, COALESCE(NULLIF(p.jersey_number, ''), '0'), COALESCE(NULLIF(p.position, ''), 'F'), 1
      FROM team_players tp
      JOIN players p ON p.id = tp.player_id
      WHERE tp.team_id = ?2 AND tp.status = 'active'
    `).bind(gameId, teamId).run().catch(() => null);
    loaded += res?.meta?.changes || 0;
  }

  return c.json({ success: true, data: { loaded } });
});

// ==========================================
// SCOREKEEPER: Manage individual lineup entries
// ==========================================
scoringRoutes.put('/games/:gameId/lineups/:lineupId', scorekeeperOrStaff, zValidator('json', z.object({
  isScrached: z.boolean().optional(),
  position: z.string().optional(),
  jerseyNumber: z.string().optional(),
  status: z.enum(['playing', 'not_playing', 'suspended']).optional(),
  isStartingGoalie: z.boolean().optional(),
  firstName: z.string().min(1).max(60).optional(),
  lastName: z.string().min(1).max(60).optional(),
})), async (c) => {
  const { gameId, lineupId } = c.req.param();
  const data = c.req.valid('json');
  const db = c.env.DB;

  // Name/number fixes flow through to the player record so the team roster
  // and stats stay right, not just this one game
  if (data.firstName || data.lastName || data.jerseyNumber || data.position) {
    const row = await db.prepare('SELECT player_id FROM game_lineups WHERE id = ? AND game_id = ?').bind(lineupId, gameId).first<any>();
    if (row?.player_id) {
      const pu: string[] = [];
      const pp: any[] = [];
      if (data.firstName) { pu.push('first_name = ?'); pp.push(data.firstName.trim()); }
      if (data.lastName) { pu.push('last_name = ?'); pp.push(data.lastName.trim()); }
      if (data.jerseyNumber) { pu.push('jersey_number = ?'); pp.push(data.jerseyNumber); }
      if (data.position) { pu.push('position = ?'); pp.push(toPlayerPosition(data.position)); }
      if (pu.length) {
        pp.push(row.player_id);
        await db.prepare(`UPDATE players SET ${pu.join(', ')} WHERE id = ?`).bind(...pp).run();
      }
    }
  }

  const updates: string[] = [];
  const params: any[] = [];
  if (data.isScrached !== undefined) { updates.push('is_scratched = ?'); params.push(data.isScrached ? 1 : 0); }
  if (data.position) { updates.push('position = ?'); params.push(data.position); }
  if (data.jerseyNumber) { updates.push('jersey_number = ?'); params.push(data.jerseyNumber); }
  if (data.status) {
    updates.push('status = ?'); params.push(data.status);
    // Keep the legacy scratch flag in sync — anything not Playing sits out
    updates.push('is_scratched = ?'); params.push(data.status === 'playing' ? 0 : 1);
  }
  if (data.isStartingGoalie !== undefined) {
    if (data.isStartingGoalie) {
      // Only one starting goalie per team per game
      const row = await db.prepare('SELECT team_id FROM game_lineups WHERE id = ? AND game_id = ?').bind(lineupId, gameId).first<any>();
      if (row) {
        await db.prepare('UPDATE game_lineups SET is_starting_goalie = 0 WHERE game_id = ? AND team_id = ?').bind(gameId, row.team_id).run();
      }
    }
    updates.push('is_starting_goalie = ?'); params.push(data.isStartingGoalie ? 1 : 0);
  }

  if (updates.length === 0) return c.json({ success: true });

  params.push(lineupId, gameId);
  await db.prepare(`UPDATE game_lineups SET ${updates.join(', ')} WHERE id = ? AND game_id = ?`).bind(...params).run();
  return c.json({ success: true });
});

// ==========================================
// GameSheet-style console: full lineup state for both teams
// (players with status + starting goalie, team coaches, sign-offs)
// ==========================================
scoringRoutes.get('/games/:gameId/lineup-state', async (c) => {
  const gameId = c.req.param('gameId');
  const db = c.env.DB;

  const game = await db.prepare(
    'SELECT id, home_team_id, away_team_id, status, officials_signed_by, officials_signed_at, officials_signed_number FROM games WHERE id = ?'
  ).bind(gameId).first<any>();
  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);

  const [lineups, coaches, signoffs, officials, refSignoffs] = await Promise.all([
    db.prepare(`
      SELECT gl.id, gl.team_id, gl.player_id, gl.jersey_number, gl.position,
        gl.status, gl.is_starting_goalie, gl.is_scratched,
        p.first_name, p.last_name
      FROM game_lineups gl
      LEFT JOIN players p ON p.id = gl.player_id
      WHERE gl.game_id = ?
      ORDER BY CAST(gl.jersey_number AS INTEGER) ASC
    `).bind(gameId).all(),
    db.prepare(`
      SELECT tc.team_id, COALESCE(NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), ''), u.email) as name, tc.role
      FROM team_coaches tc
      LEFT JOIN users u ON u.id = tc.user_id
      WHERE tc.team_id IN (?, ?)
    `).bind(game.home_team_id || '', game.away_team_id || '').all(),
    db.prepare(`
      SELECT team_id, coach_name, signed_off_at, signature_data FROM game_coaches
      WHERE game_id = ? AND role = 'roster_signoff'
    `).bind(gameId).all(),
    db.prepare('SELECT id, official_name, role, jersey_number FROM game_officials WHERE game_id = ? ORDER BY role ASC').bind(gameId).all(),
    db.prepare('SELECT id, name, usa_hockey_number, signed_at FROM game_official_signoffs WHERE game_id = ? ORDER BY signed_at ASC, name ASC').bind(gameId).all(),
  ]);

  const side = (teamId: string | null) => ({
    teamId,
    players: (lineups.results || []).filter((l: any) => l.team_id === teamId),
    coaches: (coaches.results || []).filter((tc: any) => tc.team_id === teamId),
    signoff: (signoffs.results || []).find((s: any) => s.team_id === teamId) || null,
  });

  return c.json({
    success: true,
    data: {
      home: side(game.home_team_id),
      away: side(game.away_team_id),
      officials: officials.results || [],
      officialsSignoff: game.officials_signed_by
        ? { name: game.officials_signed_by, at: game.officials_signed_at, usa_hockey_number: game.officials_signed_number }
        : null,
      officialsSignoffs: (refSignoffs.results || []).length > 0
        ? refSignoffs.results
        : (game.officials_signed_by ? [{ id: 'legacy', name: game.officials_signed_by, usa_hockey_number: game.officials_signed_number, signed_at: game.officials_signed_at }] : []),
      gameStatus: game.status,
    },
  });
});

// ==========================================
// Coach roster sign-off — required before every game
// ==========================================
scoringRoutes.post('/games/:gameId/teams/:teamId/roster-signoff', scorekeeperOrStaff, zValidator('json', z.object({
  name: z.string().min(2).max(80),
  signature: z.string().max(200000).nullable().optional(), // PNG data URL from the finger-signature pad
})), async (c) => {
  const { gameId, teamId } = c.req.param();
  const { name, signature } = c.req.valid('json');
  const db = c.env.DB;

  const id = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO game_coaches (id, game_id, team_id, coach_name, role, signature_data, signed_off_at)
    VALUES (?, ?, ?, ?, 'roster_signoff', ?, datetime('now'))
    ON CONFLICT (game_id, team_id, role) DO UPDATE SET
      coach_name = excluded.coach_name,
      signature_data = excluded.signature_data,
      signed_off_at = excluded.signed_off_at
  `).bind(id, gameId, teamId, name.trim(), signature || name.trim()).run();

  return c.json({ success: true, data: { name: name.trim() } });
});

// ==========================================
// Add a player at the table: creates the player on the TEAM roster
// (so stats follow them) and drops them into this game's lineup
// ==========================================

// players.position is CHECK-constrained (forward|defense|goalie|NULL);
// lineups use short codes. Map lineup-style input to the long form.
function toPlayerPosition(pos?: string | null): string | null {
  const p = (pos || '').trim().toLowerCase();
  if (p.startsWith('g')) return 'goalie';
  if (p.startsWith('d')) return 'defense';
  if (p.startsWith('f') || p === 'c' || p === 'lw' || p === 'rw') return 'forward';
  return null;
}

scoringRoutes.post('/games/:gameId/lineups', scorekeeperOrStaff, zValidator('json', z.object({
  teamId: z.string().min(1),
  firstName: z.string().min(1).max(60),
  lastName: z.string().min(1).max(60),
  jerseyNumber: z.string().min(1).max(4),
  position: z.string().max(20).optional(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const data = c.req.valid('json');
  const db = c.env.DB;

  const playerId = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO players (id, first_name, last_name, jersey_number, position)
    VALUES (?, ?, ?, ?, ?)
  `).bind(playerId, data.firstName.trim(), data.lastName.trim(), data.jerseyNumber, toPlayerPosition(data.position)).run();
  await db.prepare(`
    INSERT INTO team_players (team_id, player_id, status) VALUES (?, ?, 'active')
  `).bind(data.teamId, playerId).run();

  const lineupId = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO game_lineups (id, game_id, team_id, player_id, jersey_number, position, is_starter)
    VALUES (?, ?, ?, ?, ?, ?, 1)
  `).bind(lineupId, gameId, data.teamId, playerId, data.jerseyNumber, data.position || 'F').run();

  return c.json({ success: true, data: { lineupId, playerId } });
});

// Remove a player from THIS game's lineup only (team roster untouched)
scoringRoutes.delete('/games/:gameId/lineups/:lineupId', scorekeeperOrStaff, async (c) => {
  const { gameId, lineupId } = c.req.param();
  await c.env.DB.prepare('DELETE FROM game_lineups WHERE id = ? AND game_id = ?').bind(lineupId, gameId).run();
  return c.json({ success: true });
});

// ==========================================
// Officials post-game sign-off
// ==========================================
scoringRoutes.post('/games/:gameId/officials-signoff', scorekeeperOrStaff, zValidator('json', z.object({
  name: z.string().min(2).max(80),
  usaHockeyNumber: z.string().max(30).nullable().optional(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { name, usaHockeyNumber } = c.req.valid('json');
  const db = c.env.DB;

  // Games signed before multi-ref support have only the legacy columns:
  // carry that signer into the table before adding this one
  const existing = await db.prepare('SELECT COUNT(*) as n FROM game_official_signoffs WHERE game_id = ?').bind(gameId).first<any>();
  if ((existing?.n || 0) === 0) {
    const g = await db.prepare('SELECT officials_signed_by, officials_signed_number, officials_signed_at FROM games WHERE id = ?').bind(gameId).first<any>();
    if (g?.officials_signed_by && !String(g.officials_signed_by).includes(',')) {
      await db.prepare(
        'INSERT OR IGNORE INTO game_official_signoffs (id, game_id, name, usa_hockey_number, signed_at) VALUES (?, ?, ?, ?, ?)'
      ).bind(crypto.randomUUID().replace(/-/g, ''), gameId, String(g.officials_signed_by).trim(), g.officials_signed_number || null, g.officials_signed_at || new Date().toISOString().slice(0, 19).replace('T', ' ')).run();
    }
  }

  await db.prepare(`
    INSERT INTO game_official_signoffs (id, game_id, name, usa_hockey_number, signed_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT (game_id, name) DO UPDATE SET
      usa_hockey_number = excluded.usa_hockey_number,
      signed_at = excluded.signed_at
  `).bind(crypto.randomUUID().replace(/-/g, ''), gameId, name.trim(), (usaHockeyNumber || '').trim() || null).run();

  // Legacy columns stay as a joined display string so older app builds
  // (which print games.officials_signed_by verbatim) show every signer
  const all = (await db.prepare(
    'SELECT name, usa_hockey_number FROM game_official_signoffs WHERE game_id = ? ORDER BY signed_at ASC, name ASC'
  ).bind(gameId).all()).results || [];
  const joinedNames = (all as any[]).map(r => r.name).join(', ');
  const joinedNumbers = (all as any[]).map(r => r.usa_hockey_number).filter(Boolean).join(', ') || null;
  await db.prepare(
    "UPDATE games SET officials_signed_by = ?, officials_signed_number = ?, officials_signed_at = COALESCE(officials_signed_at, datetime('now')) WHERE id = ?"
  ).bind(joinedNames, joinedNumbers, gameId).run();

  // Referee sign-off is the moment the sheet is official: push it to both
  // teams' coaches and managers (idempotent via scoresheet_push_sent)
  keepAlive(c, notifyScoresheetPush(db, gameId));

  return c.json({ success: true, data: { name: name.trim() } });
});

// ==========================================
// SCOREKEEPER: Three Stars
// ==========================================
scoringRoutes.post('/games/:gameId/three-stars', scorekeeperOrStaff, zValidator('json', z.object({
  stars: z.array(z.object({
    starNumber: z.number().min(1).max(3),
    teamId: z.string(),
    jerseyNumber: z.string().optional(),
    playerName: z.string().optional(),
    playerId: z.string().optional(),
  })),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { stars } = c.req.valid('json');
  const db = c.env.DB;

  // Delete existing and re-insert
  await db.prepare('DELETE FROM game_three_stars WHERE game_id = ?').bind(gameId).run();

  for (const star of stars) {
    const id = crypto.randomUUID().replace(/-/g, '');
    await db.prepare(`
      INSERT INTO game_three_stars (id, game_id, star_number, team_id, player_id, jersey_number, player_name)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(id, gameId, star.starNumber, star.teamId, star.playerId || null, star.jerseyNumber || null, star.playerName || null).run();
  }

  return c.json({ success: true });
});

scoringRoutes.get('/games/:gameId/three-stars', async (c) => {
  const gameId = c.req.param('gameId');
  const db = c.env.DB;
  const result = await db.prepare('SELECT * FROM game_three_stars WHERE game_id = ? ORDER BY star_number ASC').bind(gameId).all();
  return c.json({ success: true, data: result.results });
});

// ==========================================
// SCOREKEEPER: Goalie Stats
// ==========================================
scoringRoutes.post('/games/:gameId/goalie-stats', scorekeeperOrStaff, zValidator('json', z.object({
  teamId: z.string(),
  jerseyNumber: z.string(),
  playerName: z.string().optional(),
  playerId: z.string().optional(),
  toiMinutes: z.number().optional(),
  shotsAgainst: z.number().optional(),
  goalsAgainst: z.number().optional(),
  isStarter: z.boolean().optional(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const data = c.req.valid('json');
  const db = c.env.DB;

  const id = crypto.randomUUID().replace(/-/g, '');
  try {
    await db.prepare(`
      INSERT INTO goalie_game_stats (id, game_id, team_id, player_id, jersey_number, player_name, toi_minutes, shots_against, goals_against, is_starter)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(game_id, team_id, player_id) DO UPDATE SET
        toi_minutes = excluded.toi_minutes,
        shots_against = excluded.shots_against,
        goals_against = excluded.goals_against,
        updated_at = datetime('now')
    `).bind(
      id, gameId, data.teamId, data.playerId || id, data.jerseyNumber,
      data.playerName || null, data.toiMinutes || 0, data.shotsAgainst || 0,
      data.goalsAgainst || 0, data.isStarter !== false ? 1 : 0
    ).run();
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }

  return c.json({ success: true, data: { id } });
});

scoringRoutes.put('/games/:gameId/goalie-stats/:statId', scorekeeperOrStaff, zValidator('json', z.object({
  toiMinutes: z.number().optional(),
  shotsAgainst: z.number().optional(),
  goalsAgainst: z.number().optional(),
})), async (c) => {
  const { statId } = c.req.param();
  const data = c.req.valid('json');
  const db = c.env.DB;

  const updates: string[] = ["updated_at = datetime('now')"];
  const params: any[] = [];
  if (data.toiMinutes !== undefined) { updates.push('toi_minutes = ?'); params.push(data.toiMinutes); }
  if (data.shotsAgainst !== undefined) { updates.push('shots_against = ?'); params.push(data.shotsAgainst); }
  if (data.goalsAgainst !== undefined) { updates.push('goals_against = ?'); params.push(data.goalsAgainst); }

  params.push(statId);
  await db.prepare(`UPDATE goalie_game_stats SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();
  return c.json({ success: true });
});

// ==========================================
// SCOREKEEPER: Shootout Rounds
// ==========================================
scoringRoutes.post('/games/:gameId/shootout', scorekeeperOrStaff, zValidator('json', z.object({
  teamId: z.string(),
  jerseyNumber: z.string(),
  playerName: z.string().optional(),
  playerId: z.string().optional(),
  goalieJersey: z.string().optional(),
  roundNumber: z.number(),
  result: z.enum(['goal', 'save', 'miss']),
  sequenceOrder: z.number(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const data = c.req.valid('json');
  const db = c.env.DB;

  const id = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO shootout_rounds (id, game_id, team_id, player_id, jersey_number, player_name, goalie_jersey, round_number, result, sequence_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, gameId, data.teamId, data.playerId || null, data.jerseyNumber, data.playerName || null, data.goalieJersey || null, data.roundNumber, data.result, data.sequenceOrder).run();

  // Mark game as shootout
  await db.prepare("UPDATE games SET is_shootout = 1, updated_at = datetime('now') WHERE id = ?").bind(gameId).run();

  return c.json({ success: true, data: { id } });
});

scoringRoutes.delete('/games/:gameId/shootout/:roundId', scorekeeperOrStaff, async (c) => {
  const { roundId } = c.req.param();
  const db = c.env.DB;
  await db.prepare('DELETE FROM shootout_rounds WHERE id = ?').bind(roundId).run();
  return c.json({ success: true });
});

// ==========================================
// SCOREKEEPER: Game Notes
// ==========================================
scoringRoutes.post('/games/:gameId/notes', scorekeeperOrStaff, zValidator('json', z.object({
  noteType: z.string().optional(),
  content: z.string(),
  period: z.number().optional(),
  gameTime: z.string().optional(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const data = c.req.valid('json');
  const db = c.env.DB;

  const id = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO game_notes (id, game_id, note_type, content, period, game_time)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(id, gameId, data.noteType || 'general', data.content, data.period || null, data.gameTime || null).run();

  return c.json({ success: true, data: { id } });
});

// ==========================================
// SCOREKEEPER: Game Officials
// ==========================================
scoringRoutes.post('/games/:gameId/officials', scorekeeperOrStaff, zValidator('json', z.object({
  officials: z.array(z.object({
    officialName: z.string(),
    role: z.string().optional(),
    jerseyNumber: z.string().optional(),
    refereeId: z.string().optional(),
  })),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { officials } = c.req.valid('json');
  const db = c.env.DB;

  // Delete existing and re-insert
  await db.prepare('DELETE FROM game_officials WHERE game_id = ?').bind(gameId).run();

  for (const official of officials) {
    const id = crypto.randomUUID().replace(/-/g, '');
    await db.prepare(`
      INSERT INTO game_officials (id, game_id, referee_id, official_name, role, jersey_number)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(id, gameId, official.refereeId || null, official.officialName, official.role || 'referee', official.jerseyNumber || null).run();
  }

  return c.json({ success: true });
});

// ==========================================
// SCOREKEEPER: Game Coaches
// ==========================================
scoringRoutes.post('/games/:gameId/coaches', scorekeeperOrStaff, zValidator('json', z.object({
  coaches: z.array(z.object({
    teamId: z.string(),
    coachName: z.string(),
    role: z.string().optional(),
    userId: z.string().optional(),
  })),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const { coaches } = c.req.valid('json');
  const db = c.env.DB;

  // Delete existing and re-insert
  await db.prepare('DELETE FROM game_coaches WHERE game_id = ?').bind(gameId).run();

  for (const coach of coaches) {
    const id = crypto.randomUUID().replace(/-/g, '');
    await db.prepare(`
      INSERT INTO game_coaches (id, game_id, team_id, coach_name, role, user_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(id, gameId, coach.teamId, coach.coachName, coach.role || 'head', coach.userId || null).run();
  }

  return c.json({ success: true });
});

// ==========================================
// SCOREKEEPER: Update scorekeeper info on game
// ==========================================
scoringRoutes.put('/games/:gameId/scorekeeper-info', scorekeeperOrStaff, zValidator('json', z.object({
  scorekeeperName: z.string().optional(),
  scorekeeperPhone: z.string().optional(),
})), async (c) => {
  const gameId = c.req.param('gameId');
  const data = c.req.valid('json');
  const db = c.env.DB;

  const updates: string[] = ["updated_at = datetime('now')"];
  const params: any[] = [];
  if (data.scorekeeperName !== undefined) { updates.push('scorekeeper_name = ?'); params.push(data.scorekeeperName); }
  if (data.scorekeeperPhone !== undefined) { updates.push('scorekeeper_phone = ?'); params.push(data.scorekeeperPhone); }

  params.push(gameId);
  await db.prepare(`UPDATE games SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();
  return c.json({ success: true });
});

// ==========================================
// HELPER: Notify coaches when game goes final
// ==========================================
async function notifyCoachesOnFinal(db: D1Database, env: Env, gameId: string) {
  const game = await db.prepare(`
    SELECT g.*, COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name,
      ed.age_group, ed.division_level, e.name as event_name, COALESCE(e.is_test, 0) as is_test
    FROM games g
    LEFT JOIN teams ht ON ht.id = g.home_team_id
    LEFT JOIN teams at2 ON at2.id = g.away_team_id
    LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
    LEFT JOIN events e ON e.id = g.event_id
    WHERE g.id = ?
  `).bind(gameId).first<any>();

  if (!game) return;
  if (game.is_test) return; // dry runs never text real coaches

  // Find coach phone numbers for both teams via registrations → users
  const coachPhones: { phone: string; teamName: string; teamId: string }[] = [];

  for (const teamId of [game.home_team_id, game.away_team_id].filter(Boolean)) {
    const teamName = teamId === game.home_team_id ? game.home_team_name : game.away_team_name;

    // Get the user who registered this team (likely a coach)
    const coaches = await db.prepare(`
      SELECT DISTINCT u.phone, u.first_name, u.last_name
      FROM registrations r
      JOIN users u ON u.id = r.registered_by
      WHERE r.team_id = ? AND r.event_id = ? AND u.phone IS NOT NULL AND u.phone != ''
    `).bind(teamId, game.event_id).all<any>();

    for (const coach of coaches.results || []) {
      if (coach.phone) {
        coachPhones.push({ phone: coach.phone, teamName, teamId });
      }
    }
  }

  if (coachPhones.length === 0) return;

  // Build the contest URL
  const siteBase = env.SITE_URL || 'https://ultimatetournaments.com';
  const contestUrl = `${siteBase}/scoring/contest/?gameId=${gameId}`;

  for (const coach of coachPhones) {
    const message = `🏒 FINAL SCORE — ${game.age_group} ${game.division_level}\n` +
      `${game.home_team_name} ${game.home_score} - ${game.away_score} ${game.away_team_name}\n` +
      `Game #${game.game_number}\n\n` +
      `If you need to contest this score, tap here: ${contestUrl}`;

    try {
      await sendTelnyxSms(env, coach.phone, message);
    } catch (err) {
      console.error(`Failed to notify coach at ${coach.phone}:`, err);
    }
  }
}

// ==========================================
// HELPER: Send SMS via Telnyx
// ==========================================
async function sendTelnyxSms(env: Env, to: string, body: string): Promise<string | null> {
  const apiKey = env.TELNYX_API_KEY;
  const fromNumber = env.TELNYX_PHONE_NUMBER;

  if (!apiKey || !fromNumber) return null;

  const digits = to.replace(/\D/g, '');
  const normalizedTo = digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits.startsWith('1') ? `+${digits}` : to.startsWith('+') ? to : `+${digits}`;

  const response = await fetch('https://api.telnyx.com/v2/messages', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromNumber,
      to: normalizedTo,
      text: body,
    }),
  });

  const result = await response.json() as any;
  if (!response.ok) {
    const errMsg = result?.errors?.[0]?.detail || result?.errors?.[0]?.title || 'Telnyx send failed';
    throw new Error(errMsg);
  }
  return result?.data?.id || null;
}

// ==========================================
// SCOREKEEPER DASHBOARD: My assigned events
// ==========================================
scoringRoutes.get('/my-events', authMiddleware, async (c) => {
  const user = c.get('user') as any;
  const db = c.env.DB;

  try {
    // Admins and directors see every current event that has games
    const roles: string[] = user?.roles || [];
    if (roles.some((r: string) => ['admin', 'director', 'tournament_director'].includes(r))) {
      const cf = await directorClaimFilter(db, user);
      const all = await db.prepare(`
        SELECT e.id, e.name, e.start_date, e.end_date, e.city, e.state,
          e.venue_id, v.name as venue_name,
          (SELECT COUNT(*) FROM games g2 WHERE g2.event_id = e.id) as game_count,
          (SELECT COUNT(*) FROM games g3 WHERE g3.event_id = e.id AND g3.status IN ('scheduled', 'warmup', 'in_progress', 'intermission')) as active_games,
          1 as is_event_scorekeeper
        FROM events e
        LEFT JOIN venues v ON v.id = e.venue_id
        WHERE (COALESCE(e.is_test, 0) = 0 OR date(e.end_date) >= date('now', '-3 days'))
          AND EXISTS (SELECT 1 FROM games g WHERE g.event_id = e.id)${cf.sql}
        ORDER BY e.start_date DESC
        LIMIT 50
      `).bind(...cf.binds).all();
      return c.json({ success: true, data: all.results });
    }

    // Find events where this user has games assigned OR is an event-level scorekeeper
    const events = await db.prepare(`
      SELECT DISTINCT e.id, e.name, e.start_date, e.end_date, e.city, e.state,
        e.venue_id, v.name as venue_name,
        CASE WHEN es.user_id IS NOT NULL
          THEN (SELECT COUNT(*) FROM games g2 WHERE g2.event_id = e.id)
          ELSE (SELECT COUNT(*) FROM games g2 WHERE g2.event_id = e.id AND g2.scorekeeper_id = ?)
        END as game_count,
        CASE WHEN es.user_id IS NOT NULL
          THEN (SELECT COUNT(*) FROM games g3 WHERE g3.event_id = e.id AND g3.status IN ('scheduled', 'warmup', 'in_progress', 'intermission'))
          ELSE (SELECT COUNT(*) FROM games g3 WHERE g3.event_id = e.id AND g3.scorekeeper_id = ? AND g3.status IN ('scheduled', 'warmup', 'in_progress', 'intermission'))
        END as active_games,
        CASE WHEN es.user_id IS NOT NULL THEN 1 ELSE 0 END as is_event_scorekeeper
      FROM events e
      LEFT JOIN event_scorekeepers es ON es.event_id = e.id AND es.user_id = ?
      LEFT JOIN games g ON g.event_id = e.id AND g.scorekeeper_id = ?
      LEFT JOIN venues v ON v.id = e.venue_id
      WHERE es.user_id IS NOT NULL OR g.scorekeeper_id IS NOT NULL
      GROUP BY e.id
      ORDER BY e.start_date DESC
    `).bind(user.id, user.id, user.id, user.id).all();

    return c.json({ success: true, data: events.results });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to fetch events' }, 500);
  }
});

// ==========================================
// SCOREKEEPER DASHBOARD: My games for an event
// ==========================================
scoringRoutes.get('/my-events/:eventId/games', authMiddleware, async (c) => {
  const user = c.get('user') as any;
  const eventId = c.req.param('eventId');
  const db = c.env.DB;

  try {
    // Check if user is an event-level scorekeeper (sees ALL games)
    const eventSk = await db.prepare(`
      SELECT user_id FROM event_scorekeepers WHERE event_id = ? AND user_id = ?
    `).bind(eventId, user.id).first();

    let games;
    if (eventSk) {
      // Event-level scorekeeper — show ALL games
      games = await db.prepare(`
        SELECT g.*,
          COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, ht.logo_url as home_team_logo,
          COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name, at2.logo_url as away_team_logo,
          vr.name as rink_name, v.name as venue_name,
          ed.age_group, ed.division_level
        FROM games g
        LEFT JOIN teams ht ON ht.id = g.home_team_id
        LEFT JOIN teams at2 ON at2.id = g.away_team_id
        LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
        LEFT JOIN venues v ON v.id = g.venue_id
        LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
        WHERE g.event_id = ?
        ORDER BY g.start_time ASC, g.game_number ASC
      `).bind(eventId).all();
    } else {
      // Game-level scorekeeper — show only assigned games
      games = await db.prepare(`
        SELECT g.*,
          COALESCE(ht.schedule_name, CASE WHEN ht.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = ht.organization_id), ht.name) || ' (' || TRIM(SUBSTR(ht.head_coach_name, INSTR(ht.head_coach_name, ' '))) || ')' ELSE ht.name END, g.home_placeholder) as home_team_name, ht.logo_url as home_team_logo,
          COALESCE(at2.schedule_name, CASE WHEN at2.head_coach_name LIKE '% %' THEN COALESCE((SELECT og.name FROM organizations og WHERE og.id = at2.organization_id), at2.name) || ' (' || TRIM(SUBSTR(at2.head_coach_name, INSTR(at2.head_coach_name, ' '))) || ')' ELSE at2.name END, g.away_placeholder) as away_team_name, at2.logo_url as away_team_logo,
          vr.name as rink_name, v.name as venue_name,
          ed.age_group, ed.division_level
        FROM games g
        LEFT JOIN teams ht ON ht.id = g.home_team_id
        LEFT JOIN teams at2 ON at2.id = g.away_team_id
        LEFT JOIN venue_rinks vr ON vr.id = g.rink_id
        LEFT JOIN venues v ON v.id = g.venue_id
        LEFT JOIN event_divisions ed ON ed.id = g.event_division_id
        WHERE g.event_id = ? AND g.scorekeeper_id = ?
        ORDER BY g.start_time ASC, g.game_number ASC
      `).bind(eventId, user.id).all();
    }

    return c.json({ success: true, data: games.results });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to fetch games' }, 500);
  }
});

// ==========================================
// ADMIN: Bulk assign scorekeeper to games
// ==========================================
scoringRoutes.put('/events/:eventId/bulk-assign', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  gameIds: z.array(z.string()).min(1),
  scorekeeperId: z.string(),
})), async (c) => {
  const eventId = c.req.param('eventId');
  const { gameIds, scorekeeperId } = c.req.valid('json');
  const db = c.env.DB;

  try {
    // Verify the user exists and has scorekeeper role
    const skUser = await db.prepare(`
      SELECT u.id, u.first_name, u.last_name, u.phone
      FROM users u
      JOIN user_roles ur ON ur.user_id = u.id
      WHERE u.id = ? AND ur.role = 'scorekeeper'
    `).bind(scorekeeperId).first<any>();

    if (!skUser) {
      return c.json({ success: false, error: 'User not found or not a scorekeeper' }, 404);
    }

    let updated = 0;
    const skName = `${skUser.first_name} ${skUser.last_name}`.trim();

    for (const gameId of gameIds) {
      const res = await db.prepare(`
        UPDATE games SET scorekeeper_id = ?, scorekeeper_name = ?, scorekeeper_phone = ?, updated_at = datetime('now')
        WHERE id = ? AND event_id = ?
      `).bind(scorekeeperId, skName, skUser.phone || null, gameId, eventId).run();
      updated += res.meta.changes || 0;
    }

    return c.json({ success: true, message: `${updated} games assigned to ${skName}` });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Bulk assign failed' }, 500);
  }
});

// ==========================================
// ADMIN: Unassign scorekeeper from games
// ==========================================
scoringRoutes.put('/events/:eventId/bulk-unassign', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  gameIds: z.array(z.string()).min(1),
})), async (c) => {
  const eventId = c.req.param('eventId');
  const { gameIds } = c.req.valid('json');
  const db = c.env.DB;

  try {
    let updated = 0;
    for (const gameId of gameIds) {
      const res = await db.prepare(`
        UPDATE games SET scorekeeper_id = NULL, scorekeeper_name = NULL, scorekeeper_phone = NULL, updated_at = datetime('now')
        WHERE id = ? AND event_id = ?
      `).bind(gameId, eventId).run();
      updated += res.meta.changes || 0;
    }

    return c.json({ success: true, message: `${updated} games unassigned` });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Bulk unassign failed' }, 500);
  }
});

// ==========================================
// ADMIN: Get scorekeepers for an event (both event-level and game-level)
// ==========================================
scoringRoutes.get('/events/:eventId/scorekeepers', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;

  try {
    // Get game-level assigned scorekeepers
    const gameLevel = await db.prepare(`
      SELECT DISTINCT u.id, u.first_name, u.last_name, u.email, u.phone,
        COUNT(g.id) as assigned_games,
        SUM(CASE WHEN g.status = 'final' THEN 1 ELSE 0 END) as completed_games,
        SUM(CASE WHEN g.status IN ('in_progress', 'warmup', 'intermission') THEN 1 ELSE 0 END) as active_games
      FROM games g
      JOIN users u ON u.id = g.scorekeeper_id
      WHERE g.event_id = ? AND g.scorekeeper_id IS NOT NULL
      GROUP BY u.id
      ORDER BY u.last_name, u.first_name
    `).bind(eventId).all();

    // Get event-level scorekeepers
    const eventLevel = await db.prepare(`
      SELECT es.id as assignment_id, es.user_id, es.created_at,
             u.id, u.first_name, u.last_name, u.email, u.phone
      FROM event_scorekeepers es
      JOIN users u ON u.id = es.user_id
      WHERE es.event_id = ?
      ORDER BY u.last_name, u.first_name
    `).bind(eventId).all();

    return c.json({ success: true, data: gameLevel.results, eventScorekeepers: eventLevel.results });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to fetch scorekeepers' }, 500);
  }
});

// ==========================================
// ADMIN: Add scorekeeper to event (event-level — sees all games)
// ==========================================
scoringRoutes.post('/events/:eventId/event-scorekeepers', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  userIds: z.array(z.string()).min(1),
})), async (c) => {
  const eventId = c.req.param('eventId');
  const { userIds } = c.req.valid('json');
  const db = c.env.DB;

  try {
    let added = 0;
    for (const userId of userIds) {
      try {
        await db.prepare(`
          INSERT INTO event_scorekeepers (id, event_id, user_id)
          VALUES (?, ?, ?)
        `).bind(crypto.randomUUID().replace(/-/g, ''), eventId, userId).run();
        added++;
      } catch {
        // unique constraint — already assigned, skip
      }
    }
    return c.json({ success: true, message: `${added} scorekeeper(s) added to event` });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to add event scorekeeper' }, 500);
  }
});

// ==========================================
// ADMIN: Remove scorekeeper from event (event-level)
// ==========================================
scoringRoutes.delete('/events/:eventId/event-scorekeepers/:userId', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const eventId = c.req.param('eventId');
  const userId = c.req.param('userId');
  const db = c.env.DB;

  try {
    await db.prepare(`DELETE FROM event_scorekeepers WHERE event_id = ? AND user_id = ?`).bind(eventId, userId).run();
    return c.json({ success: true, message: 'Scorekeeper removed from event' });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Failed to remove scorekeeper' }, 500);
  }
});

// ==========================================
// Admin: manual standings order (drag-and-drop on the Standings tab).
// Order is per division; display + bracket seeding follow it.
// ==========================================
scoringRoutes.put('/events/:eventId/standings-order', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;
  const body = await c.req.json().catch(() => ({})) as any;
  const divisionId = String(body.divisionId || '').trim();
  const teamIds: string[] = Array.isArray(body.teamIds) ? body.teamIds.map((t: any) => String(t)) : [];
  if (!divisionId || teamIds.length === 0) {
    return c.json({ success: false, error: 'divisionId and teamIds are required' }, 400);
  }
  await db.prepare('DELETE FROM standings_overrides WHERE event_id = ? AND event_division_id = ?')
    .bind(eventId, divisionId).run();
  for (let i = 0; i < teamIds.length; i++) {
    await db.prepare(
      'INSERT INTO standings_overrides (id, event_id, event_division_id, team_id, sort_order) VALUES (?, ?, ?, ?, ?)'
    ).bind(crypto.randomUUID().replace(/-/g, ''), eventId, divisionId, teamIds[i], i).run();
  }
  const { resolveBracketGames: rbg } = await import('../lib/standings');
  const res = await rbg(db, eventId, { force: true }).catch(() => null);
  return c.json({ success: true, data: { saved: teamIds.length, bracket_filled: res?.filled || 0 } });
});

scoringRoutes.delete('/events/:eventId/standings-order/:divisionId', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  await db.prepare('DELETE FROM standings_overrides WHERE event_id = ? AND event_division_id = ?')
    .bind(c.req.param('eventId'), c.req.param('divisionId')).run();
  return c.json({ success: true });
});

// ==========================================
// Tournament Director tools
// ==========================================

// All current events (with or without games) for the director tool screens
scoringRoutes.get('/director-events', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const user = c.get('user');
  // PIN-claimed directors (non-admin) see ONLY their claimed events;
  // no claims at all = no events (fail closed - director is self-addable)
  const cf = await directorClaimFilter(db, user);
  const claimFilter = cf.sql;
  const binds: any[] = cf.binds;
  const rows = (await db.prepare(`
    SELECT e.id, e.name, e.start_date, e.end_date, e.city, e.state, e.logo_url
    FROM events e
    WHERE (COALESCE(e.is_test, 0) = 0 OR date(e.end_date) >= date('now', '-3 days'))
      AND date(e.end_date) >= date('now', '-1 day')
      AND (e.status IN ('published', 'registration_open', 'active') OR COALESCE(e.is_test, 0) = 1)${claimFilter}
    ORDER BY e.start_date ASC
    LIMIT 30
  `).bind(...binds).all()).results || [];
  return c.json({ success: true, data: rows });
});

// Approved teams with their follow codes, grouped by division - so a
// director can hand any parent their team code on the spot
scoringRoutes.get('/events/:eventId/team-codes', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const rows = (await db.prepare(`
    SELECT ed.age_group as ed_age, ed.division_level as ed_level,
      er.age_group as raw_age,
      COALESCE(t.schedule_name, t.name, er.team_name) as team_name,
      t.parent_invite_code, t.invite_code
    FROM event_registrations er
    LEFT JOIN teams t ON t.id = er.team_id
    LEFT JOIN event_divisions ed ON ed.id = er.event_division_id
    WHERE er.event_id = ? AND er.status = 'approved'
    ORDER BY team_name
  `).bind(c.req.param('eventId')).all()).results || [];
  return c.json({ success: true, data: rows });
});
