import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import type { Env } from '../types';
import { authMiddleware, requireRole, isDataRestricted, redactContactInfo } from '../middleware/auth';
import { sendRegistrationConfirmationEmail } from '../lib/registration-email';
import { sendApprovalEmail } from '../lib/approval-email';
import { sendHotelConfirmationEmail } from '../lib/hotel-confirmation-email';
import { getResolvedFields } from '../lib/template-overrides';

export const registrationRoutes = new Hono<{ Bindings: Env }>();

// ==================
// Register team for event (one-click from coach/manager portal)
// ==================
const registerSchema = z.object({
  eventDivisionId: z.string(),
  teamId: z.string(),
  notes: z.string().optional(),
});

registrationRoutes.post('/', authMiddleware, requireRole('admin', 'director', 'organization', 'coach', 'manager'), zValidator('json', registerSchema), async (c) => {
  const data = c.req.valid('json');
  const user = c.get('user');
  const db = c.env.DB;

  // Verify division exists and is open
  const division = await db.prepare(`
    SELECT ed.*, e.name as event_name, e.id as event_id
    FROM event_divisions ed
    JOIN events e ON e.id = ed.event_id
    WHERE ed.id = ? AND ed.status = 'open'
  `).bind(data.eventDivisionId).first<any>();

  if (!division) {
    return c.json({ success: false, error: 'Division not found or registration is closed' }, 400);
  }

  // Check if team is already registered
  const existing = await db.prepare(`
    SELECT id FROM registrations
    WHERE event_division_id = ? AND team_id = ? AND status NOT IN ('rejected', 'withdrawn')
  `).bind(data.eventDivisionId, data.teamId).first();

  if (existing) {
    return c.json({ success: false, error: 'Team is already registered for this division' }, 409);
  }

  // Check capacity
  if (division.max_teams && division.current_team_count >= division.max_teams) {
    // Auto-waitlist if full
    const regId = crypto.randomUUID().replace(/-/g, '');
    await db.prepare(`
      INSERT INTO registrations (id, event_id, event_division_id, team_id, registered_by, status, amount_cents)
      VALUES (?, ?, ?, ?, ?, 'waitlisted', ?)
    `).bind(regId, division.event_id, data.eventDivisionId, data.teamId, user.id, division.price_cents).run();

    return c.json({
      success: true,
      data: { id: regId, status: 'waitlisted', message: 'Division is full. Team has been waitlisted.' },
    }, 201);
  }

  const regId = crypto.randomUUID().replace(/-/g, '');

  // Create registration
  await db.prepare(`
    INSERT INTO registrations (id, event_id, event_division_id, team_id, registered_by, status, amount_cents, notes)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
  `).bind(regId, division.event_id, data.eventDivisionId, data.teamId, user.id, division.price_cents, data.notes || null).run();

  // Snapshot current roster
  const players = await db.prepare(`
    SELECT player_id, p.jersey_number, p.position
    FROM team_players tp
    JOIN players p ON p.id = tp.player_id
    WHERE tp.team_id = ? AND tp.status = 'active'
  `).bind(data.teamId).all<any>();

  for (const player of players.results || []) {
    await db.prepare(`
      INSERT INTO registration_rosters (id, registration_id, player_id, jersey_number, position)
      VALUES (?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID().replace(/-/g, ''), regId, player.player_id,
      player.jersey_number, player.position
    ).run();
  }

  // Send registration confirmation email
  let emailSent = false;
  try {
    const team = await db.prepare('SELECT name, age_group, head_coach_name, head_coach_email FROM teams WHERE id = ?')
      .bind(data.teamId).first<any>();
    const event = await db.prepare('SELECT name, city, state, start_date, end_date, price_cents, deposit_cents, logo_url FROM events WHERE id = ?')
      .bind(division.event_id).first<any>();

    if (team && event) {
      const startDate = new Date(event.start_date + 'T12:00:00');
      const endDate = new Date(event.end_date + 'T12:00:00');
      const eventDateStr = `${startDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} - ${endDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;

      // Send to the coach email, falling back to the registering user's email
      const recipientEmail = team.head_coach_email || user.email;
      const recipientName = team.head_coach_name || `${user.first_name || ''} ${user.last_name || ''}`.trim() || team.name;

      // Fetch admin-customized template overrides from DB
      const overrides = await getResolvedFields(c.env.DB, 'registration_confirmation');

      const result = await sendRegistrationConfirmationEmail(c.env, {
        recipientEmail,
        recipientName,
        teamName: team.name,
        ageGroup: division.age_group || team.age_group,
        division: division.division_level || undefined,
        eventName: event.name,
        eventDate: eventDateStr,
        eventCity: `${event.city}, ${event.state}`,
        headCoachName: team.head_coach_name || undefined,
        priceCents: event.price_cents || undefined,
        depositCents: event.deposit_cents || undefined,
        eventLogoUrl: event.logo_url || undefined,
        _overrides: overrides,
      } as any);
      emailSent = result.success;
    }
  } catch (err: any) {
    console.error('Registration confirmation email error:', err);
  }

  return c.json({
    success: true,
    data: {
      id: regId,
      status: 'pending',
      email_sent: emailSent,
      message: `Registration received for ${division.event_name}. You will receive a confirmation email shortly.`,
    },
  }, 201);
});

// ==================
// ADMIN/DIRECTOR: List ALL registrations across all events
// ==================
registrationRoutes.get('/all', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const { status: statusFilter, search, event_id } = c.req.query();

  // Auto-migrate
  try { await db.prepare("ALTER TABLE event_registrations ADD COLUMN event_division_id TEXT").run(); } catch (_) {}

  // Normalized registrations
  let q1 = `
    SELECT r.*,
      t.name as team_name, t.schedule_name, (SELECT og.name FROM organizations og WHERE og.id = t.organization_id) as org_name,
      t.age_group as team_age_group, t.division_level as team_division_level, t.city as team_city, t.state as team_state,
      t.usa_hockey_roster_url, t.mhr_url,
      t.logo_url as team_logo_url,
      t.head_coach_name, t.head_coach_email, t.head_coach_phone,
      t.manager_name, t.manager_email, t.manager_phone,
      ed.age_group as division_age_group, ed.division_level,
      u.first_name as registered_by_first, u.last_name as registered_by_last, u.email as registered_by_email, u.phone as registered_by_phone,
      e.name as event_name, COALESCE(e.is_test,0) as event_is_test, e.city as event_city, e.state as event_state, e.start_date as event_start_date,
      h1.hotel_name as hotel_choice_1_name, h1.id as hotel_choice_1_id,
      h2.hotel_name as hotel_choice_2_name, h2.id as hotel_choice_2_id,
      h3.hotel_name as hotel_choice_3_name, h3.id as hotel_choice_3_id,
      'normalized' as _source
    FROM registrations r
    JOIN teams t ON t.id = r.team_id
    JOIN event_divisions ed ON ed.id = r.event_division_id
    JOIN users u ON u.id = r.registered_by
    JOIN events e ON e.id = r.event_id
    LEFT JOIN event_hotels h1 ON h1.id = r.hotel_choice_1
    LEFT JOIN event_hotels h2 ON h2.id = r.hotel_choice_2
    LEFT JOIN event_hotels h3 ON h3.id = r.hotel_choice_3
    WHERE 1=1
  `;
  const p1: string[] = [];
  if (statusFilter) { q1 += ' AND r.status = ?'; p1.push(statusFilter); }
  if (event_id) { q1 += ' AND r.event_id = ?'; p1.push(event_id); }
  if (search) {
    q1 += ' AND (LOWER(t.name) LIKE ? OR LOWER(e.name) LIKE ?)';
    const s = `%${search.toLowerCase()}%`;
    p1.push(s, s);
  }
  q1 += ' ORDER BY r.created_at DESC';
  const norm = await db.prepare(q1).bind(...p1).all();

  // Consumer registrations
  let q2 = `
    SELECT er.*,
      er.team_name, ct.schedule_name, (SELECT og.name FROM organizations og WHERE og.id = ct.organization_id) as org_name, er.age_group as team_age_group, COALESCE(ct.division_level, er.division) as team_division_level,
      CASE WHEN er.team_id IS NOT NULL THEN ct.usa_hockey_roster_url ELSE (SELECT t2.usa_hockey_roster_url FROM teams t2 WHERE LOWER(t2.name) = LOWER(er.team_name) AND t2.usa_hockey_roster_url IS NOT NULL AND t2.usa_hockey_roster_url != '' LIMIT 1) END as usa_hockey_roster_url,
      CASE WHEN er.team_id IS NOT NULL THEN ct.mhr_url ELSE (SELECT t3.mhr_url FROM teams t3 WHERE LOWER(t3.name) = LOWER(er.team_name) AND t3.mhr_url IS NOT NULL AND t3.mhr_url != '' LIMIT 1) END as mhr_url,
      ct.city as team_city, ct.state as team_state, ct.logo_url as team_logo_url,
      ct.head_coach_name, ct.head_coach_email, ct.head_coach_phone,
      ct.manager_name, ct.manager_email, ct.manager_phone,
      COALESCE(ced.age_group, er.age_group) as division_age_group,
      COALESCE(ced.division_level, er.division) as division_level,
      er.manager_first_name as registered_by_first, er.manager_last_name as registered_by_last,
      er.email1 as registered_by_email, er.phone as registered_by_phone,
      e.name as event_name, COALESCE(e.is_test,0) as event_is_test, e.city as event_city, e.state as event_state, e.start_date as event_start_date,
      ch1.hotel_name as hotel_choice_1_name, ch1.id as hotel_choice_1_id,
      ch2.hotel_name as hotel_choice_2_name, ch2.id as hotel_choice_2_id,
      ch3.hotel_name as hotel_choice_3_name, ch3.id as hotel_choice_3_id,
      'consumer' as _source
    FROM event_registrations er
    LEFT JOIN event_divisions ced ON ced.id = er.event_division_id
    LEFT JOIN teams ct ON ct.id = er.team_id
    JOIN events e ON e.id = er.event_id
    LEFT JOIN event_hotels ch1 ON ch1.id = er.hotel_choice_1
    LEFT JOIN event_hotels ch2 ON ch2.id = er.hotel_choice_2
    LEFT JOIN event_hotels ch3 ON ch3.id = er.hotel_choice_3
    WHERE 1=1
  `;
  const p2: string[] = [];
  if (statusFilter) { q2 += ' AND er.status = ?'; p2.push(statusFilter); }
  if (event_id) { q2 += ' AND er.event_id = ?'; p2.push(event_id); }
  if (search) {
    q2 += ' AND (LOWER(er.team_name) LIKE ? OR LOWER(e.name) LIKE ?)';
    const s = `%${search.toLowerCase()}%`;
    p2.push(s, s);
  }
  q2 += ' ORDER BY er.created_at DESC';
  const cons = await db.prepare(q2).bind(...p2).all();

  const all = [
    ...(norm.results || []),
    ...(cons.results || []).map((er: any) => ({
      ...er,
      team_id: er.id,
      event_division_id: er.event_division_id || null,
      amount_cents: er.payment_amount_cents || null,
      paid_cents: null,
      registered_by_name: [er.manager_first_name, er.manager_last_name].filter(Boolean).join(' ') || null,
    })),
  ];

  all.sort((a: any, b: any) => (b.created_at || '').localeCompare(a.created_at || ''));

  // Restricted staff see registrations WITHOUT contact info
 const restrictedAll = await isDataRestricted(c);
 return c.json({ success: true, data: restrictedAll ? redactContactInfo(all) : all, total: all.length });
});

// ==================
// ADMIN/DIRECTOR: List registrations for an event
// ==================
registrationRoutes.get('/event/:eventId', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;
  const { status, division_id } = c.req.query();

  // Auto-migrate: add hotel choice columns if missing
  try { await db.prepare("ALTER TABLE registrations ADD COLUMN hotel_choice_1 TEXT").run(); } catch (_) {}
  try { await db.prepare("ALTER TABLE registrations ADD COLUMN hotel_choice_2 TEXT").run(); } catch (_) {}
  try { await db.prepare("ALTER TABLE registrations ADD COLUMN hotel_choice_3 TEXT").run(); } catch (_) {}
  // Auto-migrate: add event_division_id to consumer registrations for division assignment
  try { await db.prepare("ALTER TABLE event_registrations ADD COLUMN event_division_id TEXT").run(); } catch (_) {}

  // --- Query 1: Normalized registrations (from auth flow) ---
  let query1 = `
    SELECT r.*,
      t.name as team_name, t.schedule_name, (SELECT og.name FROM organizations og WHERE og.id = t.organization_id) as org_name,
      t.age_group as team_age_group, t.city as team_city, t.state as team_state,
      t.logo_url as team_logo_url,
      t.head_coach_name, t.head_coach_email, t.head_coach_phone,
      t.manager_name, t.manager_email, t.manager_phone,
      ed.age_group as division_age_group, ed.division_level,
      u.first_name as registered_by_first, u.last_name as registered_by_last, u.email as registered_by_email, u.phone as registered_by_phone,
      (SELECT COUNT(*) FROM registration_rosters rr WHERE rr.registration_id = r.id) as roster_count,
      h1.hotel_name as hotel_choice_1_name, h1.id as hotel_choice_1_id,
      h2.hotel_name as hotel_choice_2_name, h2.id as hotel_choice_2_id,
      h3.hotel_name as hotel_choice_3_name, h3.id as hotel_choice_3_id,
      'normalized' as _source
    FROM registrations r
    JOIN teams t ON t.id = r.team_id
    JOIN event_divisions ed ON ed.id = r.event_division_id
    JOIN users u ON u.id = r.registered_by
    LEFT JOIN event_hotels h1 ON h1.id = r.hotel_choice_1
    LEFT JOIN event_hotels h2 ON h2.id = r.hotel_choice_2
    LEFT JOIN event_hotels h3 ON h3.id = r.hotel_choice_3
    WHERE r.event_id = ?
  `;
  const params1: string[] = [eventId];

  if (status) {
    query1 += ' AND r.status = ?';
    params1.push(status);
  }
  if (division_id) {
    query1 += ' AND r.event_division_id = ?';
    params1.push(division_id);
  }

  query1 += ' ORDER BY r.created_at DESC';

  const normalizedResult = await db.prepare(query1).bind(...params1).all();

  // --- Query 2: Consumer registrations (event_registrations table) ---
  let query2 = `
    SELECT er.*,
      er.team_name as team_name,
      er.age_group as team_age_group,
      ct2.city as team_city,
      ct2.state as team_state,
      ct2.logo_url as team_logo_url,
      ct2.head_coach_name, ct2.head_coach_email, ct2.head_coach_phone,
      ct2.manager_name, ct2.manager_email, ct2.manager_phone,
      COALESCE(ced.age_group, er.age_group) as division_age_group,
      COALESCE(ced.division_level, er.division) as division_level,
      er.manager_first_name as registered_by_first,
      er.manager_last_name as registered_by_last,
      er.email1 as registered_by_email,
      er.phone as registered_by_phone,
      0 as roster_count,
      ch1.hotel_name as hotel_choice_1_name, ch1.id as hotel_choice_1_id,
      ch2.hotel_name as hotel_choice_2_name, ch2.id as hotel_choice_2_id,
      ch3.hotel_name as hotel_choice_3_name, ch3.id as hotel_choice_3_id,
      'consumer' as _source
    FROM event_registrations er
    LEFT JOIN event_divisions ced ON ced.id = er.event_division_id
    LEFT JOIN teams ct2 ON ct2.id = er.team_id
    LEFT JOIN event_hotels ch1 ON ch1.id = er.hotel_choice_1
    LEFT JOIN event_hotels ch2 ON ch2.id = er.hotel_choice_2
    LEFT JOIN event_hotels ch3 ON ch3.id = er.hotel_choice_3
    WHERE er.event_id = ?
  `;
  const params2: string[] = [eventId];

  if (status) {
    query2 += ' AND er.status = ?';
    params2.push(status);
  }
  if (division_id) {
    query2 += ' AND er.event_division_id = ?';
    params2.push(division_id);
  }

  query2 += ' ORDER BY er.created_at DESC';

  const consumerResult = await db.prepare(query2).bind(...params2).all();

  // --- Merge both result sets ---
  const allRegistrations = [
    ...(normalizedResult.results || []),
    ...(consumerResult.results || []).map((er: any) => ({
      ...er,
      // Map consumer fields to match the Registration interface
      // Real team id when the registration is linked (most are, these days);
      // the reg id placeholder only for unlinked ones. Aliasing er.id for ALL
      // rows put registration ids in the schedule builder's team dropdowns,
      // and assigning one to a game failed the teams foreign key.
      team_id: er.team_id || er.id,
      event_division_id: er.event_division_id || null,
      amount_cents: er.payment_amount_cents || null,
      paid_cents: null,
      approved_by: null,
      approved_at: null,
      stripe_payment_intent_id: null,
      registered_by_name: [er.manager_first_name, er.manager_last_name].filter(Boolean).join(' ') || null,
    })),
  ];

  // Sort merged results by created_at DESC
  allRegistrations.sort((a: any, b: any) => {
    const dateA = a.created_at || '';
    const dateB = b.created_at || '';
    return dateB.localeCompare(dateA);
  });

  return c.json({ success: true, data: allRegistrations });
});

// ==================
// ADMIN/DIRECTOR: Approve registration
// ==================
// ==================
// EVENT CHECK-IN (director desk flow)
// ==================
registrationRoutes.get('/admin/checkin/:eventId', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;
  const regs = await db.prepare(`
    SELECT er.id, er.team_id, er.team_name, er.age_group, er.division, er.status, er.payment_status,
      er.checked_in_at, er.checked_in_by,
      COALESCE(ct.schedule_name, ct.name, er.team_name) as display_name,
      COALESCE(ct.head_coach_name, er.coach_name) as coach_name,
      ed.price_cents as division_price_cents, e2.price_cents as event_price_cents,
      COALESCE(er.card_paid_cents, CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents, 0) ELSE 0 END) as card_cents,
      (SELECT COALESCE(SUM(rp.amount_cents), 0) FROM registration_payments rp WHERE rp.registration_id = er.id) as manual_cents,
      (SELECT COUNT(*) FROM team_players tp WHERE tp.team_id = er.team_id AND tp.status = 'active') as roster_count,
      (SELECT COUNT(*) FROM user_follows uf WHERE uf.team_id = er.team_id) as follower_count
    FROM event_registrations er
    LEFT JOIN teams ct ON ct.id = er.team_id
    LEFT JOIN event_divisions ed ON ed.id = er.event_division_id
    JOIN events e2 ON e2.id = er.event_id
    WHERE er.event_id = ? AND er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment')
    ORDER BY er.age_group, er.team_name
  `).bind(eventId).all<any>();

  const rows = (regs.results || []).map((r: any) => {
    const expected = r.division_price_cents || r.event_price_cents || 0;
    const paid = (r.card_cents || 0) + (r.manual_cents || 0);
    return {
      ...r,
      expected_cents: expected,
      paid_cents: paid,
      balance_cents: Math.max(0, expected - paid),
      missing_roster: (r.roster_count || 0) === 0,
    };
  });

  // Per-player game-day statuses for the whole event in one query
  const statuses = await db.prepare(
    'SELECT team_id, player_id, status FROM event_player_status WHERE event_id = ?'
  ).bind(eventId).all<any>();

  // Coach and manager contacts per team, so staff can call a missing team.
  // App users (team_coaches/team_managers -> users.phone) plus the phone
  // from the registration form as a fallback.
  const contacts = await db.prepare(`
    SELECT x.team_id, u.first_name || ' ' || u.last_name as name, u.phone, x.role
    FROM (
      SELECT team_id, user_id, 'Coach' as role FROM team_coaches
      UNION SELECT team_id, user_id, 'Manager' FROM team_managers
    ) x
    JOIN users u ON u.id = x.user_id
    WHERE x.team_id IN (SELECT team_id FROM event_registrations WHERE event_id = ?1 AND team_id IS NOT NULL)
      AND u.phone IS NOT NULL AND u.phone != ''
  `).bind(eventId).all<any>();
  const contactsByTeam: Record<string, any[]> = {};
  for (const ct of (contacts.results || []) as any[]) {
    (contactsByTeam[ct.team_id] = contactsByTeam[ct.team_id] || []).push({ name: ct.name, phone: ct.phone, role: ct.role });
  }
  const regPhones = await db.prepare(
    "SELECT team_id, coach_name, coach_phone, phone FROM event_registrations WHERE event_id = ?1 AND team_id IS NOT NULL"
  ).bind(eventId).all<any>();
  for (const r of (regPhones.results || []) as any[]) {
    const ph = r.coach_phone || r.phone;
    if (!ph) continue;
    const list = (contactsByTeam[r.team_id] = contactsByTeam[r.team_id] || []);
    if (!list.some(c0 => String(c0.phone).replace(/\D/g, '') === String(ph).replace(/\D/g, ''))) {
      list.push({ name: r.coach_name || 'Registration contact', phone: ph, role: 'Registration' });
    }
  }

  return c.json({ success: true, data: { teams: rows, player_statuses: statuses.results || [], contacts: contactsByTeam } });
});

registrationRoutes.post('/admin/checkin/:eventId/toggle/:regId', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const { eventId, regId } = c.req.param();
  const user = c.get('user');
  const db = c.env.DB;
  const reg = await db.prepare('SELECT id, checked_in_at FROM event_registrations WHERE id = ? AND event_id = ?').bind(regId, eventId).first<any>();
  if (!reg) return c.json({ success: false, error: 'Registration not found' }, 404);
  if (reg.checked_in_at) {
    await db.prepare('UPDATE event_registrations SET checked_in_at = NULL, checked_in_by = NULL WHERE id = ?').bind(regId).run();
    return c.json({ success: true, data: { checked_in: false } });
  }
  await db.prepare("UPDATE event_registrations SET checked_in_at = datetime('now'), checked_in_by = ? WHERE id = ?").bind(user.id, regId).run();
  return c.json({ success: true, data: { checked_in: true } });
});

// ==================
// COACH SELF CHECK-IN: a coach or manager checks in their own team from the
// app. GET lists their teams' check-in state for the event; POST checks one
// in (no self-UNcheck - directors undo mistakes from their tool).
// ==================
registrationRoutes.get('/checkin/:eventId/mine', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const user = c.get('user');
  const db = c.env.DB;
  const isStaff = (user.roles || []).some((r: string) => ['admin', 'director'].includes(r));
  // Staff see every approved team (rink-side check-in from any screen);
  // coaches and managers see just their own
  const rows = isStaff
    ? await db.prepare(`
        SELECT er.id as reg_id, er.checked_in_at, er.age_group,
          COALESCE(t.schedule_name, t.name, er.team_name) as team_name
        FROM event_registrations er
        LEFT JOIN teams t ON t.id = er.team_id
        WHERE er.event_id = ? AND er.status = 'approved'
        ORDER BY er.age_group, team_name
      `).bind(eventId).all<any>()
    : await db.prepare(`
        SELECT er.id as reg_id, er.checked_in_at, er.age_group,
          COALESCE(t.schedule_name, t.name, er.team_name) as team_name
        FROM event_registrations er
        JOIN teams t ON t.id = er.team_id
        WHERE er.event_id = ?1 AND er.status = 'approved'
          AND er.team_id IN (
            SELECT team_id FROM team_coaches WHERE user_id = ?2
            UNION SELECT team_id FROM team_managers WHERE user_id = ?2
          )
      `).bind(eventId, user.id).all<any>();
  return c.json({ success: true, data: rows.results || [] });
});

registrationRoutes.post('/checkin/:eventId/mine/:regId', authMiddleware, async (c) => {
  const { eventId, regId } = c.req.param();
  const user = c.get('user');
  const db = c.env.DB;
  const isStaff = (user.roles || []).some((r: string) => ['admin', 'director'].includes(r));
  const reg = isStaff
    ? await db.prepare(`
        SELECT er.id, er.checked_in_at FROM event_registrations er
        WHERE er.id = ? AND er.event_id = ? AND er.status = 'approved'
      `).bind(regId, eventId).first<any>()
    : await db.prepare(`
        SELECT er.id, er.checked_in_at FROM event_registrations er
        WHERE er.id = ? AND er.event_id = ? AND er.status = 'approved'
          AND er.team_id IN (
            SELECT team_id FROM team_coaches WHERE user_id = ?3
            UNION SELECT team_id FROM team_managers WHERE user_id = ?3
          )
      `).bind(regId, eventId, user.id).first<any>();
  if (!reg) return c.json({ success: false, error: 'Not your team, or not approved for this event' }, 403);
  if (!reg.checked_in_at) {
    await db.prepare("UPDATE event_registrations SET checked_in_at = datetime('now'), checked_in_by = ? WHERE id = ?").bind(user.id, regId).run();
  }
  return c.json({ success: true, data: { checked_in: true } });
});

// ==================
// PER-GAME CHECK-IN: teams check in before EVERY game. Coaches/managers
// check their own team in; admins/directors can check in (and undo) either
// team of any game.
// ==================
registrationRoutes.get('/game-checkins/:eventId', authMiddleware, async (c) => {
  const eventId = c.req.param('eventId');
  const db = c.env.DB;
  const rows = await db.prepare(`
    SELECT gc.game_id, gc.team_id, gc.checked_in_at
    FROM game_checkins gc JOIN games g ON g.id = gc.game_id
    WHERE g.event_id = ?
  `).bind(eventId).all<any>();
  return c.json({ success: true, data: rows.results || [] });
});

registrationRoutes.post('/game-checkins/:gameId/:teamId', authMiddleware, async (c) => {
  const { gameId, teamId } = c.req.param();
  const user = c.get('user');
  const db = c.env.DB;
  const game = await db.prepare('SELECT id, home_team_id, away_team_id FROM games WHERE id = ?').bind(gameId).first<any>();
  if (!game) return c.json({ success: false, error: 'Game not found' }, 404);
  if (game.home_team_id !== teamId && game.away_team_id !== teamId) {
    return c.json({ success: false, error: 'That team is not in this game' }, 400);
  }
  const isStaff = (user.roles || []).some((r: string) => ['admin', 'director'].includes(r));
  if (!isStaff) {
    const mine = await db.prepare(`
      SELECT 1 as ok FROM (
        SELECT team_id FROM team_coaches WHERE user_id = ?1
        UNION SELECT team_id FROM team_managers WHERE user_id = ?1
      ) WHERE team_id = ?2
    `).bind(user.id, teamId).first<any>();
    if (!mine) return c.json({ success: false, error: 'Only that team\'s coach or manager can check them in' }, 403);
  }
  const ins = await db.prepare(
    "INSERT OR IGNORE INTO game_checkins (game_id, team_id, checked_in_by) VALUES (?, ?, ?)"
  ).bind(gameId, teamId, user.id).run();
  if ((ins.meta?.changes || 0) > 0) {
    // First game check-in doubles as the event arrival
    await db.prepare(`
      UPDATE event_registrations SET checked_in_at = datetime('now'), checked_in_by = ?
      WHERE event_id = (SELECT event_id FROM games WHERE id = ?) AND team_id = ? AND checked_in_at IS NULL
    `).bind(user.id, gameId, teamId).run().catch(() => {});
    try {
      const { notifyLockerOnCheckin } = await import('../lib/push');
      c.executionCtx.waitUntil(notifyLockerOnCheckin(db, gameId as string, teamId as string).catch(() => {}));
    } catch { /* non-Workers env */ }
  }
  return c.json({ success: true, data: { checked_in: true } });
});

// Roster for a game check-in: ensures game_lineups rows exist for the team
// (copied from the active roster), returns them with per-game statuses.
// Shared permission rule: team's coach/manager, or admin/director.
async function canActOnTeam(db: any, user: any, teamId: string): Promise<boolean> {
  if ((user.roles || []).some((r: string) => ['admin', 'director'].includes(r))) return true;
  const mine = await db.prepare(`
    SELECT 1 as ok FROM (
      SELECT team_id FROM team_coaches WHERE user_id = ?1
      UNION SELECT team_id FROM team_managers WHERE user_id = ?1
    ) WHERE team_id = ?2
  `).bind(user.id, teamId).first();
  return !!mine;
}

registrationRoutes.get('/game-checkins/:gameId/:teamId/roster', authMiddleware, async (c) => {
  const { gameId, teamId } = c.req.param();
  const user = c.get('user');
  const db = c.env.DB;
  const game = await db.prepare('SELECT id, home_team_id, away_team_id FROM games WHERE id = ?').bind(gameId).first<any>();
  if (!game || (game.home_team_id !== teamId && game.away_team_id !== teamId)) {
    return c.json({ success: false, error: 'Game or team not found' }, 404);
  }
  if (!(await canActOnTeam(db, user, teamId))) {
    return c.json({ success: false, error: 'Only that team\'s coach or manager can open this roster' }, 403);
  }
  // Seed lineups from the active roster (idempotent). One statement, not a
  // per-player loop: a loop that dies partway leaves a partial lineup that
  // reads as a short bench at check-in
  await db.prepare(`
    INSERT OR IGNORE INTO game_lineups (id, game_id, team_id, player_id, jersey_number, position, is_starter)
    SELECT lower(hex(randomblob(16))), ?1, ?2, p.id, COALESCE(NULLIF(p.jersey_number, ''), '0'), COALESCE(NULLIF(p.position, ''), 'F'), 1
    FROM team_players tp
    JOIN players p ON p.id = tp.player_id
    WHERE tp.team_id = ?2 AND tp.status = 'active'
  `).bind(gameId, teamId).run().catch(() => {});
  const rows = await db.prepare(`
    SELECT gl.id as lineup_id, gl.jersey_number, gl.position, COALESCE(gl.status, 'playing') as status,
      COALESCE(gl.is_starting_goalie, 0) as is_starting_goalie,
      p.first_name, p.last_name
    FROM game_lineups gl JOIN players p ON p.id = gl.player_id
    WHERE gl.game_id = ? AND gl.team_id = ?
    ORDER BY CAST(gl.jersey_number AS INTEGER), p.last_name
  `).bind(gameId, teamId).all<any>();
  const checked = await db.prepare('SELECT checked_in_at FROM game_checkins WHERE game_id = ? AND team_id = ?').bind(gameId, teamId).first<any>();
  const signoff = await db.prepare(
    "SELECT coach_name, signed_off_at FROM game_coaches WHERE game_id = ? AND team_id = ? AND role = 'roster_signoff'"
  ).bind(gameId, teamId).first<any>();
  return c.json({ success: true, data: { players: rows.results || [], checked_in_at: checked?.checked_in_at || null, signoff: signoff || null } });
});

registrationRoutes.put('/game-checkins/:gameId/:teamId/roster', authMiddleware, zValidator('json', z.object({
  statuses: z.array(z.object({
    lineup_id: z.string().min(1),
    status: z.enum(['playing', 'out', 'suspended']),
  })).max(60),
  // Jersey fixes made at check-in (numbers must be on the sheet and accurate)
  numbers: z.array(z.object({
    lineup_id: z.string().min(1),
    jersey_number: z.string().regex(/^\d{1,2}$/),
  })).max(60).optional(),
  starting_goalie_lineup_id: z.string().nullable().optional(),
  signoff: z.object({ name: z.string().min(2).max(80), signature: z.string().max(200000).nullable().optional() }).optional(),
})), async (c) => {
  const { gameId, teamId } = c.req.param();
  const { statuses, numbers, starting_goalie_lineup_id, signoff } = c.req.valid('json');
  const user = c.get('user');
  const db = c.env.DB;
  const game = await db.prepare('SELECT id, home_team_id, away_team_id FROM games WHERE id = ?').bind(gameId).first<any>();
  if (!game || (game.home_team_id !== teamId && game.away_team_id !== teamId)) {
    return c.json({ success: false, error: 'Game or team not found' }, 404);
  }
  if (!(await canActOnTeam(db, user, teamId))) {
    return c.json({ success: false, error: 'Only that team\'s coach or manager can check this team in' }, 403);
  }
  for (const s of statuses) {
    await db.prepare(
      "UPDATE game_lineups SET status = ?, is_scratched = ? WHERE id = ? AND game_id = ? AND team_id = ?"
    ).bind(s.status, s.status === 'playing' ? 0 : 1, s.lineup_id, gameId, teamId).run();
  }
  for (const n of numbers || []) {
    if (parseInt(n.jersey_number, 10) < 1) continue; // '0' is the no-number placeholder, never store it as a fix
    await db.prepare('UPDATE game_lineups SET jersey_number = ? WHERE id = ? AND game_id = ? AND team_id = ?')
      .bind(n.jersey_number, n.lineup_id, gameId, teamId).run();
    // Keep the team roster in step so the next game seeds the right number
    await db.prepare('UPDATE players SET jersey_number = ? WHERE id = (SELECT player_id FROM game_lineups WHERE id = ? AND game_id = ? AND team_id = ?)')
      .bind(n.jersey_number, n.lineup_id, gameId, teamId).run().catch(() => {});
  }
  if (starting_goalie_lineup_id !== undefined) {
    await db.prepare('UPDATE game_lineups SET is_starting_goalie = 0 WHERE game_id = ? AND team_id = ?').bind(gameId, teamId).run();
    if (starting_goalie_lineup_id) {
      await db.prepare('UPDATE game_lineups SET is_starting_goalie = 1 WHERE id = ? AND game_id = ? AND team_id = ?')
        .bind(starting_goalie_lineup_id, gameId, teamId).run();
    }
  }
  if (signoff?.name) {
    // Same row the scoring console's signature pad writes - the scorekeeper
    // and the official scoresheet read this sign-off
    await db.prepare(`
      INSERT INTO game_coaches (id, game_id, team_id, user_id, coach_name, role, signature_data, signed_off_at)
      VALUES (?, ?, ?, ?, ?, 'roster_signoff', ?, datetime('now'))
      ON CONFLICT (game_id, team_id, role) DO UPDATE SET
        coach_name = excluded.coach_name,
        user_id = excluded.user_id,
        signature_data = excluded.signature_data,
        signed_off_at = excluded.signed_off_at
    `).bind(crypto.randomUUID().replace(/-/g, ''), gameId, teamId, user.id, signoff.name.trim(), signoff.signature || signoff.name.trim()).run();
  }
  const ins = await db.prepare('INSERT OR IGNORE INTO game_checkins (game_id, team_id, checked_in_by) VALUES (?, ?, ?)')
    .bind(gameId, teamId, user.id).run();
  if ((ins.meta?.changes || 0) > 0) {
    // First game check-in doubles as the event arrival
    await db.prepare(`
      UPDATE event_registrations SET checked_in_at = datetime('now'), checked_in_by = ?
      WHERE event_id = (SELECT event_id FROM games WHERE id = ?) AND team_id = ? AND checked_in_at IS NULL
    `).bind(user.id, gameId, teamId).run().catch(() => {});
    try {
      const { notifyLockerOnCheckin } = await import('../lib/push');
      c.executionCtx.waitUntil(notifyLockerOnCheckin(db, gameId as string, teamId as string).catch(() => {}));
    } catch { /* non-Workers env */ }
  }
  return c.json({ success: true, data: { checked_in: true, updated: statuses.length } });
});

registrationRoutes.delete('/game-checkins/:gameId/:teamId', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const { gameId, teamId } = c.req.param();
  await c.env.DB.prepare('DELETE FROM game_checkins WHERE game_id = ? AND team_id = ?').bind(gameId, teamId).run();
  return c.json({ success: true, data: { checked_in: false } });
});

registrationRoutes.put('/admin/checkin/:eventId/player-status', authMiddleware, requireRole('admin', 'director'), zValidator('json', z.object({
  teamId: z.string(),
  playerId: z.string(),
  status: z.enum(['playing', 'absent', 'suspended']),
})), async (c) => {
  const eventId = c.req.param('eventId');
  const { teamId, playerId, status } = c.req.valid('json');
  const db = c.env.DB;
  await db.prepare(`
    INSERT INTO event_player_status (id, event_id, team_id, player_id, status)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(event_id, player_id) DO UPDATE SET status = excluded.status, team_id = excluded.team_id, updated_at = datetime('now')
  `).bind(crypto.randomUUID().replace(/-/g, ''), eventId, teamId, playerId, status).run();
  return c.json({ success: true });
});

// Push "check in now" to teams that have not checked in yet
registrationRoutes.post('/admin/checkin/:eventId/notify', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const eventId = c.req.param('eventId');
  const user = c.get('user');
  const db = c.env.DB;
  const { teamAudience, sendExpoPushNotifications, logNotification, createUserNotifications } = await import('../lib/push');
  const ev = await db.prepare('SELECT name FROM events WHERE id = ?').bind(eventId).first<any>();
  if (!ev) return c.json({ success: false, error: 'Event not found' }, 404);
  const pending = await db.prepare(`
    SELECT DISTINCT er.team_id FROM event_registrations er
    WHERE er.event_id = ? AND er.checked_in_at IS NULL AND er.team_id IS NOT NULL
      AND er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment')
  `).bind(eventId).all<any>();
  const teamIds = (pending.results || []).map((r: any) => r.team_id as string);
  if (teamIds.length === 0) return c.json({ success: true, data: { sent: 0, teams: 0 }, message: 'All teams are checked in' });
  const { tokens, userIds } = await teamAudience(db, teamIds);
  const title = `Check in now - ${ev.name}`;
  const body = 'Your team has not checked in yet. Open the app to review your roster, then check in at the tournament desk.';
  const pushData = { type: 'event_checkin', event_id: eventId };
  const sent = tokens.length ? await sendExpoPushNotifications(tokens, title, body, pushData) : 0;
  await logNotification(db, {
    type: 'checkin_reminder', title, body, audience: 'team_followers',
    target_id: eventId, sent_count: sent, sent_by: user.id,
  });
  if (userIds.length) await createUserNotifications(db, userIds, title, body, 'event_checkin', pushData);
  return c.json({ success: true, data: { sent, teams: teamIds.length } });
});

// ==================
// ADMIN: Drag-to-reorder participants (sets display order per registration)
// ==================
registrationRoutes.put('/admin/reorder', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const body = await c.req.json().catch(() => ({})) as { order?: string[] };
  const order = Array.isArray(body.order) ? body.order.filter(id => typeof id === 'string') : [];
  if (order.length === 0 || order.length > 500) {
    return c.json({ success: false, error: 'order must be a list of 1-500 registration ids' }, 400);
  }
  const db = c.env.DB;
  for (let i = 0; i < order.length; i++) {
    await db.prepare('UPDATE event_registrations SET sort_order = ? WHERE id = ?').bind(i + 1, order[i]).run().catch(() => {});
    await db.prepare('UPDATE registrations SET sort_order = ? WHERE id = ?').bind(i + 1, order[i]).run().catch(() => {});
  }
  return c.json({ success: true, data: { updated: order.length } });
});

registrationRoutes.post('/:id/approve', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const regId = c.req.param('id');
  const user = c.get('user');
  const db = c.env.DB;
  const body = await c.req.json().catch(() => ({})) as { hotelId?: string; skipHotel?: boolean };

  // Check both tables for the registration
  let isConsumer = false;
  let reg = await db.prepare('SELECT * FROM registrations WHERE id = ?').bind(regId).first<any>();
  if (!reg) {
    reg = await db.prepare('SELECT * FROM event_registrations WHERE id = ?').bind(regId).first<any>();
    if (reg) isConsumer = true;
  }
  if (!reg) {
    return c.json({ success: false, error: 'Registration not found' }, 404);
  }

  if (reg.status !== 'pending' && reg.status !== 'waitlisted') {
    return c.json({ success: false, error: `Cannot approve a registration with status: ${reg.status}` }, 400);
  }

  const event = await db.prepare('SELECT name, city, state, start_date, end_date, price_cents FROM events WHERE id = ?')
    .bind(reg.event_id).first<any>();

  // For consumer registrations, build a pseudo-team object from the registration data
  let team: any = null;
  if (isConsumer) {
    // Try to get team state from linked team if team_id exists
    let teamState: string | null = null;
    let teamCity: string | null = null;
    let coachPhone: string | null = null;
    let linkedCoachEmail: string | null = null;
    let linkedCoachName: string | null = null;
    let linkedManagerEmail: string | null = null;
    let linkedManagerPhone: string | null = null;
    let linkedManagerName: string | null = null;
    if (reg.team_id) {
      const linkedTeam = await db.prepare('SELECT city, state, head_coach_phone, head_coach_name, head_coach_email, manager_name, manager_email, manager_phone FROM teams WHERE id = ?')
        .bind(reg.team_id).first<any>();
      if (linkedTeam) {
        teamState = linkedTeam.state;
        teamCity = linkedTeam.city;
        coachPhone = linkedTeam.head_coach_phone;
        linkedCoachEmail = linkedTeam.head_coach_email;
        linkedCoachName = linkedTeam.head_coach_name;
        linkedManagerEmail = linkedTeam.manager_email;
        linkedManagerPhone = linkedTeam.manager_phone;
        linkedManagerName = linkedTeam.manager_name;
      }
    }
    team = {
      name: reg.team_name,
      age_group: reg.age_group,
      city: teamCity,
      state: teamState,
      // Prefer the linked team's actual head coach; fall back to the registrant.
      // The registration form does not capture a coach name, so without the
      // linked-team fallback these names come through blank on emails.
      head_coach_name: linkedCoachName || [reg.manager_first_name, reg.manager_last_name].filter(Boolean).join(' ') || null,
      head_coach_email: linkedCoachEmail || reg.email1,
      head_coach_phone: coachPhone || reg.phone || null,
      manager_name: linkedManagerName,
      manager_email: linkedManagerEmail,
      manager_phone: linkedManagerPhone,
    };
  } else {
    team = await db.prepare('SELECT name, age_group, city, state, head_coach_name, head_coach_email, head_coach_phone, manager_name, manager_email, manager_phone FROM teams WHERE id = ?')
      .bind(reg.team_id).first<any>();
  }

  // Check if event has hotels configured
  const eventHotels = await db.prepare('SELECT COUNT(*) as cnt FROM event_hotels WHERE event_id = ?')
    .bind(reg.event_id).first<any>();
  const hasHotels = eventHotels && eventHotels.cnt > 0;

  // Non-local teams require hotel selection (applies to all registration types).
  // skipHotel = admin explicitly approving without one (local team, own lodging, etc.)
  if (hasHotels && !body.hotelId && !body.skipHotel) {
    // States can be stored as abbreviations or full names ("IL" vs "Illinois") — normalize both sides
    const STATE_ABBR: Record<string, string> = {
      ALABAMA: 'AL', ALASKA: 'AK', ARIZONA: 'AZ', ARKANSAS: 'AR', CALIFORNIA: 'CA', COLORADO: 'CO',
      CONNECTICUT: 'CT', DELAWARE: 'DE', FLORIDA: 'FL', GEORGIA: 'GA', HAWAII: 'HI', IDAHO: 'ID',
      ILLINOIS: 'IL', INDIANA: 'IN', IOWA: 'IA', KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA',
      MAINE: 'ME', MARYLAND: 'MD', MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN',
      MISSISSIPPI: 'MS', MISSOURI: 'MO', MONTANA: 'MT', NEBRASKA: 'NE', NEVADA: 'NV',
      'NEW HAMPSHIRE': 'NH', 'NEW JERSEY': 'NJ', 'NEW MEXICO': 'NM', 'NEW YORK': 'NY',
      'NORTH CAROLINA': 'NC', 'NORTH DAKOTA': 'ND', OHIO: 'OH', OKLAHOMA: 'OK', OREGON: 'OR',
      PENNSYLVANIA: 'PA', 'RHODE ISLAND': 'RI', 'SOUTH CAROLINA': 'SC', 'SOUTH DAKOTA': 'SD',
      TENNESSEE: 'TN', TEXAS: 'TX', UTAH: 'UT', VERMONT: 'VT', VIRGINIA: 'VA', WASHINGTON: 'WA',
      'WEST VIRGINIA': 'WV', WISCONSIN: 'WI', WYOMING: 'WY',
    };
    const norm = (s: string) => { const u = (s || '').trim().toUpperCase(); return STATE_ABBR[u] || u; };
    const sameState = team && event && team.state && event.state && norm(team.state) === norm(event.state);
    // The registrant can also declare local (needs_hotel = 0) during registration
    const declaredLocal = isConsumer && reg.needs_hotel === 0 && reg.needs_hotel !== null;
    const isLocal = sameState || declaredLocal;
    if (!isLocal) {
      return c.json({ success: false, error: 'Hotel selection required for non-local teams', requiresHotel: true }, 400);
    }
  }

  // If hotel provided, look it up for the email
  let hotelInfo: any = null;
  if (body.hotelId) {
    // Pull the event hotel, falling back to the master hotel record for contact
    // details when the event-level row was created without them.
    hotelInfo = await db.prepare(`
      SELECT eh.*,
        COALESCE(eh.contact_name, mh.contact_name) as contact_name,
        COALESCE(eh.contact_title, mh.contact_title) as contact_title,
        COALESCE(eh.contact_phone, mh.contact_phone) as contact_phone,
        COALESCE(eh.contact_email, mh.contact_email) as contact_email,
        COALESCE(eh.phone, mh.phone) as phone
      FROM event_hotels eh
      LEFT JOIN master_hotels mh ON mh.id = eh.master_hotel_id
      WHERE eh.id = ?
    `).bind(body.hotelId).first<any>();
    if (isConsumer) {
      try { await db.prepare("ALTER TABLE event_registrations ADD COLUMN hotel_assigned TEXT").run(); } catch (_) {}
      await db.prepare('UPDATE event_registrations SET hotel_assigned = ? WHERE id = ?').bind(body.hotelId, regId).run();
    } else {
      try { await db.prepare("ALTER TABLE registrations ADD COLUMN hotel_assigned TEXT").run(); } catch (_) {}
      await db.prepare('UPDATE registrations SET hotel_assigned = ? WHERE id = ?').bind(body.hotelId, regId).run();
    }
  }

  // Update registration status
  if (isConsumer) {
    await db.prepare(`
      UPDATE event_registrations SET status = 'approved', updated_at = datetime('now')
      WHERE id = ?
    `).bind(regId).run();
  } else {
    await db.prepare(`
      UPDATE registrations SET status = 'approved', approved_by = ?, approved_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).bind(user.id, regId).run();

    // Increment division team count (only for normalized registrations with divisions)
    if (reg.event_division_id) {
      await db.prepare(`
        UPDATE event_divisions SET current_team_count = current_team_count + 1 WHERE id = ?
      `).bind(reg.event_division_id).run();
    }
  }

  // Audit log (non-fatal — a failed audit write must never block the approval or its emails)
  await db.prepare(`
    INSERT INTO audit_log (id, user_id, action, entity_type, entity_id, details)
    VALUES (?, ?, 'registration.approved', 'registration', ?, ?)
  `).bind(crypto.randomUUID().replace(/-/g, ''), user.id, regId, JSON.stringify({ team_name: team?.name, hotel_id: body.hotelId || null, source: isConsumer ? 'consumer' : 'normalized' })).run()
    .catch((err: any) => console.error('Audit log insert failed (non-fatal), user:', user.id, err?.message));

  // Send approval email
  let emailSent = false;
  let emailCcSent: string[] = [];
  try {
    let divisionInfo: any = null;
    if (!isConsumer && reg.event_division_id) {
      divisionInfo = await db.prepare('SELECT age_group, division_level FROM event_divisions WHERE id = ?')
        .bind(reg.event_division_id).first<any>();
    }

    if (team && event) {
      const startDate = new Date(event.start_date + 'T12:00:00');
      const eventDateStr = startDate.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });

      const recipientEmail = team.head_coach_email || user.email;
      const recipientName = team.head_coach_name || team.name;

      // CC the manager and any other registration contacts (dedup, exclude the recipient).
      // For team-based regs, also pull emails from team_managers.
      const ccCandidates: (string | null | undefined)[] = [team.manager_email];
      if (isConsumer) {
        ccCandidates.push(reg.email1, reg.email2);
      } else if (reg.team_id) {
        const mgrs = await db.prepare(`
          SELECT u.email FROM users u JOIN team_managers tm ON tm.user_id = u.id WHERE tm.team_id = ?
        `).bind(reg.team_id).all<{ email: string }>();
        for (const m of mgrs.results || []) ccCandidates.push(m.email);
      }
      const approvalCc = [...new Set(ccCandidates
        .filter((e): e is string => !!e && e.includes('@'))
        .map(e => e.toLowerCase()))]
        .filter(e => e !== (recipientEmail || '').toLowerCase());
      emailCcSent = approvalCc;

      // Determine payment status from the registration
      let paymentStatus = 'unpaid';
      if (!isConsumer) {
        if (reg.paid_cents && reg.amount_cents && reg.paid_cents >= reg.amount_cents) {
          paymentStatus = 'paid';
        } else if (reg.paid_cents && reg.paid_cents > 0) {
          paymentStatus = 'partial';
        }
      } else {
        // Consumer registrations use payment_status field
        if (reg.payment_status === 'paid') paymentStatus = 'paid';
        else if (reg.payment_status === 'partial') paymentStatus = 'partial';
      }

      // Fetch admin-customized template overrides from DB
      const approvalTemplateId = paymentStatus === 'paid' ? 'approval_paid' : paymentStatus === 'partial' ? 'approval_deposit' : 'approval_unpaid';
      const approvalOverrides = await getResolvedFields(c.env.DB, approvalTemplateId);

      const result = await sendApprovalEmail(c.env, {
        recipientEmail,
        recipientName,
        ccEmails: approvalCc,
        teamName: team.name,
        ageGroup: divisionInfo?.age_group || reg.age_group || team.age_group,
        division: divisionInfo?.division_level || reg.division || undefined,
        eventName: event.name,
        eventDate: eventDateStr,
        eventCity: `${event.city}, ${event.state}`,
        paymentStatus,
        priceCents: event.price_cents || undefined,
        payUrl: `https://ultimatetournaments.com/pay?reg=${regId}`,
        noHotelNeeded: !hotelInfo && hasHotels,
        hotelInfo: hotelInfo ? {
          name: hotelInfo.hotel_name,
          address: hotelInfo.address,
          city: hotelInfo.city,
          state: hotelInfo.state,
          phone: hotelInfo.phone,
          rateDescription: hotelInfo.rate_description,
          bookingUrl: hotelInfo.booking_url,
          bookingCode: hotelInfo.booking_code,
          pricePerNight: hotelInfo.price_per_night,
          bookingCutoffDate: hotelInfo.booking_cutoff_date,
          importantNotes: hotelInfo.important_notes,
          contactName: hotelInfo.contact_name,
          contactTitle: hotelInfo.contact_title,
          contactPhone: hotelInfo.contact_phone,
          contactEmail: hotelInfo.contact_email,
        } : undefined,
        socialCardUrl: `${(c.env as any).API_URL || 'https://uht.chad-157.workers.dev'}/api/social/card/${regId}.png`,
        _overrides: approvalOverrides,
      } as any);
      emailSent = result.success;
    }
  } catch (err: any) {
    console.error('Approval email error:', err);
  }

  // Send hotel confirmation email to hotel contact
  let hotelEmailSent = false;
  if (hotelInfo && hotelInfo.contact_email) {
    try {
      // Get manager info (for consumer regs, use the registration fields)
      let managerName = '';
      let managerEmail = '';
      let managerPhone = '';
      if (isConsumer) {
        // The registrant is the manager — fall back through second contact,
        // the linked team's manager, then the primary registration contact.
        managerName = [reg.manager_first_name, reg.manager_last_name].filter(Boolean).join(' ')
          || team.manager_name || '';
        managerEmail = reg.email2 || team.manager_email || reg.email1 || '';
        managerPhone = reg.phone2 || team.manager_phone || reg.phone || '';
      } else {
        // Look up team managers
        try {
          const mgrRow = await db.prepare(`
            SELECT u.first_name, u.last_name, u.email, u.phone
            FROM users u JOIN team_managers tm ON tm.user_id = u.id
            WHERE tm.team_id = ? LIMIT 1
          `).bind(reg.team_id).first<any>();
          if (mgrRow) {
            managerName = [mgrRow.first_name, mgrRow.last_name].filter(Boolean).join(' ');
            managerEmail = mgrRow.email || '';
            managerPhone = mgrRow.phone || '';
          }
        } catch {}
        if (!managerEmail) managerEmail = team.manager_email || '';
        if (!managerPhone) managerPhone = team.manager_phone || '';
        if (!managerName && (managerEmail || managerPhone)) managerName = team.manager_name || '';
      }

      // Last resort: if we still have an email but no name, look the person up
      // in users so the hotel never gets a bare email address with no name.
      const nameFromEmail = async (email: string): Promise<string> => {
        if (!email) return '';
        try {
          const u = await db.prepare('SELECT first_name, last_name FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1')
            .bind(email).first<any>();
          return u ? [u.first_name, u.last_name].filter(Boolean).join(' ') : '';
        } catch { return ''; }
      };

      let coachName = team.head_coach_name || '';
      if (!coachName) coachName = await nameFromEmail(team.head_coach_email || '');
      if (!managerName) managerName = await nameFromEmail(managerEmail);

      // Don't repeat the same person as both coach and manager
      const sameContact = managerEmail && team.head_coach_email
        && managerEmail.toLowerCase() === String(team.head_coach_email).toLowerCase();

      const startDate = new Date(event.start_date + 'T12:00:00');
      const hotelEventDate = startDate.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });

      let divisionInfo2: any = null;
      if (!isConsumer && reg.event_division_id) {
        divisionInfo2 = await db.prepare('SELECT age_group, division_level FROM event_divisions WHERE id = ?')
          .bind(reg.event_division_id).first<any>();
      }

      const hotelResult = await sendHotelConfirmationEmail(c.env, {
        hotelContactEmail: hotelInfo.contact_email,
        hotelContactName: hotelInfo.contact_name || '',
        hotelName: hotelInfo.hotel_name,
        teamName: team.name,
        ageGroup: divisionInfo2?.age_group || reg.age_group || team.age_group || '',
        division: divisionInfo2?.division_level || reg.division || undefined,
        eventName: event.name,
        eventDate: hotelEventDate,
        eventCity: `${event.city}, ${event.state}`,
        coachName,
        coachEmail: team.head_coach_email || '',
        coachPhone: team.head_coach_phone || '',
        managerName: sameContact ? '' : managerName,
        managerEmail: sameContact ? '' : managerEmail,
        managerPhone: sameContact ? '' : managerPhone,
      });
      hotelEmailSent = hotelResult.success;
    } catch (err: any) {
      console.error('Hotel confirmation email error:', err);
    }
  }

  // Approved inside the 30-day window: send the tournament guide instantly
  // instead of making the team wait for a sweep that already passed
  try {
    c.executionCtx.waitUntil(
      import('../lib/event-info-sweep')
        .then(m => m.sendEventInfoOnApproval(c.env, regId))
        .catch((err: any) => console.error('Guide-on-approval error:', err))
    );
  } catch {}

  return c.json({
    success: true,
    message: 'Registration approved',
    email_sent: emailSent,
    email_recipient: team?.head_coach_email || null,
    email_cc: emailCcSent,
    hotel_email_sent: hotelEmailSent,
  });
});

// ==================
// ADMIN/DIRECTOR: Reject registration
// ==================
registrationRoutes.post('/:id/reject', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const regId = c.req.param('id');
  const user = c.get('user');
  const db = c.env.DB;
  const body = await c.req.json().catch(() => ({}));

  // Check both tables
  let isConsumer = false;
  const normReg = await db.prepare('SELECT id FROM registrations WHERE id = ?').bind(regId).first();
  if (!normReg) {
    const consumerReg = await db.prepare('SELECT id FROM event_registrations WHERE id = ?').bind(regId).first();
    if (consumerReg) isConsumer = true;
    else return c.json({ success: false, error: 'Registration not found' }, 404);
  }

  const tableName = isConsumer ? 'event_registrations' : 'registrations';
  await db.prepare(`
    UPDATE ${tableName} SET status = 'rejected', notes = COALESCE(?, notes), updated_at = datetime('now')
    WHERE id = ?
  `).bind(body.reason || null, regId).run();

  await db.prepare(`
    INSERT INTO audit_log (id, user_id, action, entity_type, entity_id, details)
    VALUES (?, ?, 'registration.rejected', 'registration', ?, ?)
  `).bind(crypto.randomUUID().replace(/-/g, ''), user.id, regId, JSON.stringify({ reason: body.reason, source: isConsumer ? 'consumer' : 'normalized' })).run()
    .catch((err: any) => console.error('Audit log insert failed (non-fatal), user:', user.id, err?.message));

  return c.json({ success: true, message: 'Registration rejected' });
});

// ==================
// ADMIN: Delete registration (for testing/cleanup)
// ==================
registrationRoutes.delete('/:id', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const regId = c.req.param('id');
  const user = c.get('user');
  const db = c.env.DB;

  try {
    // Check both tables
    let tableName = 'registrations';
    let reg = await db.prepare('SELECT id, event_id FROM registrations WHERE id = ?').bind(regId).first<any>();
    if (!reg) {
      reg = await db.prepare('SELECT id, event_id FROM event_registrations WHERE id = ?').bind(regId).first<any>();
      if (reg) tableName = 'event_registrations';
      else return c.json({ success: false, error: 'Registration not found' }, 404);
    }

    // Delete all related records first to avoid FK constraints
    await db.prepare('DELETE FROM discount_codes WHERE registration_id = ?').bind(regId).run().catch(() => {});
    await db.prepare('DELETE FROM special_requests WHERE registration_id = ?').bind(regId).run().catch(() => {});
    await db.prepare('DELETE FROM registration_rosters WHERE registration_id = ?').bind(regId).run().catch(() => {});

    // Delete the registration
    await db.prepare(`DELETE FROM ${tableName} WHERE id = ?`).bind(regId).run();

    // Audit log (non-fatal — must not fail the delete or poison the response)
    await db.prepare(`
      INSERT INTO audit_log (id, user_id, action, entity_type, entity_id, details)
      VALUES (?, ?, 'registration.deleted', 'registration', ?, ?)
    `).bind(
      crypto.randomUUID().replace(/-/g, ''),
      user.id,
      regId,
      JSON.stringify({ source: tableName === 'event_registrations' ? 'consumer' : 'normalized' })
    ).run().catch((err: any) => console.error('Audit log insert failed (non-fatal), user:', user.id, err?.message));

    return c.json({ success: true, message: 'Registration deleted' });
  } catch (err: any) {
    console.error('Delete registration error:', err);
    return c.json({ success: false, error: err.message || 'Failed to delete registration' }, 500);
  }
});

// ==================
// ADMIN: Manual add team to event (existing team or create new)
// ==================
const adminAddTeamSchema = z.object({
  eventDivisionId: z.string(),
  // Either provide an existing team ID...
  teamId: z.string().optional(),
  // ...or provide details to create a new team
  newTeam: z.object({
    name: z.string().min(1),
    ageGroup: z.string().min(1),
    divisionLevel: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    headCoachName: z.string().optional(),
    headCoachEmail: z.string().optional(),
    headCoachPhone: z.string().optional(),
  }).optional(),
  autoApprove: z.boolean().optional(),
  notes: z.string().optional(),
});

registrationRoutes.post('/admin/add-team', authMiddleware, requireRole('admin', 'director'), zValidator('json', adminAddTeamSchema), async (c) => {
  const data = c.req.valid('json');
  const user = c.get('user');
  const db = c.env.DB;

  // Must provide either teamId or newTeam
  if (!data.teamId && !data.newTeam) {
    return c.json({ success: false, error: 'Provide either teamId or newTeam' }, 400);
  }

  // Verify division exists
  const division = await db.prepare(`
    SELECT ed.*, e.name as event_name, e.id as event_id
    FROM event_divisions ed
    JOIN events e ON e.id = ed.event_id
    WHERE ed.id = ?
  `).bind(data.eventDivisionId).first<any>();

  if (!division) {
    return c.json({ success: false, error: 'Division not found' }, 404);
  }

  let teamId = data.teamId || '';
  let teamName = '';

  // If creating a new team
  if (data.newTeam) {
    teamId = crypto.randomUUID().replace(/-/g, '');
    teamName = data.newTeam.name;
    // Separate invite codes for coaches (invite_code) and parents (parent_invite_code)
    const codeChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let inviteCode = '';
    const randBytes = crypto.getRandomValues(new Uint8Array(6));
    for (let i = 0; i < 6; i++) inviteCode += codeChars[randBytes[i] % codeChars.length];
    let parentInviteCode = '';
    const parentRandBytes = crypto.getRandomValues(new Uint8Array(6));
    for (let i = 0; i < 6; i++) parentInviteCode += codeChars[parentRandBytes[i] % codeChars.length];
    await db.prepare(`
      INSERT INTO teams (id, name, age_group, division_level, city, state,
        head_coach_name, head_coach_email, head_coach_phone, invite_code, parent_invite_code, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).bind(
      teamId, data.newTeam.name, data.newTeam.ageGroup,
      data.newTeam.divisionLevel || null, data.newTeam.city || null, data.newTeam.state || null,
      data.newTeam.headCoachName || null, data.newTeam.headCoachEmail || null, data.newTeam.headCoachPhone || null,
      inviteCode, parentInviteCode
    ).run();
  } else {
    // Verify existing team
    const team = await db.prepare('SELECT id, name FROM teams WHERE id = ?').bind(teamId).first<any>();
    if (!team) return c.json({ success: false, error: 'Team not found' }, 404);
    teamName = team.name;
  }

  // Check if already registered
  const existing = await db.prepare(`
    SELECT id FROM registrations
    WHERE event_division_id = ? AND team_id = ? AND status NOT IN ('rejected', 'withdrawn')
  `).bind(data.eventDivisionId, teamId).first();

  if (existing) {
    return c.json({ success: false, error: `${teamName} is already registered for this division` }, 409);
  }

  // Create registration
  const regId = crypto.randomUUID().replace(/-/g, '');
  const status = data.autoApprove !== false ? 'approved' : 'pending';

  await db.prepare(`
    INSERT INTO registrations (id, event_id, event_division_id, team_id, registered_by, status, amount_cents, notes,
      ${status === 'approved' ? 'approved_by, approved_at,' : ''} created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?,
      ${status === 'approved' ? '?, datetime(\'now\'),' : ''} datetime('now'), datetime('now'))
  `).bind(
    regId, division.event_id, data.eventDivisionId, teamId, user.id, status, division.price_cents, data.notes || null,
    ...(status === 'approved' ? [user.id] : [])
  ).run();

  // Increment division team count if auto-approved
  if (status === 'approved') {
    await db.prepare(`
      UPDATE event_divisions SET current_team_count = current_team_count + 1 WHERE id = ?
    `).bind(data.eventDivisionId).run();
  }

  // Audit log
  await db.prepare(`
    INSERT INTO audit_log (id, user_id, action, entity_type, entity_id, details)
    VALUES (?, ?, 'registration.admin_added', 'registration', ?, ?)
  `).bind(
    crypto.randomUUID().replace(/-/g, ''), user.id, regId,
    JSON.stringify({ team_id: teamId, team_name: teamName, auto_approved: status === 'approved', new_team: !!data.newTeam })
  ).run();

  return c.json({
    success: true,
    data: {
      id: regId,
      team_id: teamId,
      team_name: teamName,
      status,
      message: `${teamName} added to ${division.age_group} ${division.division_level}${status === 'approved' ? ' (auto-approved)' : ''}.`,
    },
  }, 201);
});
