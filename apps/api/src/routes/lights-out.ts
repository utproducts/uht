import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import type { Env } from '../types';
import { authMiddleware, requireRole } from '../middleware/auth';
import { ImageResponse } from 'workers-og';

/*
  LIGHTS OUT INVITATIONAL - invite-request registration.
  Public: list past events + submit a request (always lands as 'pending';
  every star claim is checked against game_three_stars for the admin).
  Admin: list requests, approve/deny - approval sends the "you're in" email.
*/

export const lightsOutRoutes = new Hono<{ Bindings: Env }>();

const FROM = 'Ultimate Hockey Tournaments <johnny@ultimatetournaments.com>';
const LIGHTS_OUT_PRICE_CENTS = 55000; // $550 per player, paid in full
const LIGHTS_OUT_DEPOSIT_CENTS = 20000; // $200 non-refundable deposit option

async function sendEmail(env: Env, to: string, subject: string, html: string) {
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${(env as any).RESEND_API}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [to], subject, html }),
    });
  } catch {}
}

// Each city has its own logo (STL = Arch, Chicago = skyline). Every email
// with a known location passes logoFor(loc) so a Chicago family never sees
// the St. Louis Arch in their header.
const STL_LOGO = 'https://ultimatetournaments.com/lights-out-logo.png';
const CHICAGO_LOGO = 'https://ultimatetournaments.com/lights-out-chicago-logo.png';
const logoFor = (loc: { key: string }) => (loc.key === 'chicago' ? CHICAGO_LOGO : STL_LOGO);

function emailShell(inner: string, logo: string = STL_LOGO): string {
  return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#04091a;">
  <div style="max-width:560px;margin:0 auto;padding:36px 22px;font-family:Arial,Helvetica,sans-serif;">
    <div style="text-align:center;margin-bottom:26px;">
      <img src="${logo}" alt="Lights Out Invitational" width="230" style="max-width:70%;" />
    </div>
    <div style="background:#0a1228;border:1px solid rgba(0,204,255,.35);border-radius:16px;padding:28px 24px;color:#dbe8f5;font-size:14px;line-height:1.65;">
      ${inner}
    </div>
    <p style="text-align:center;color:#55637a;font-size:11px;margin-top:22px;">Ultimate Hockey Tournaments · Lights Out Invitational<br>
      <a href="https://ultimatetournaments.com/unsubscribe" style="color:#55637a;text-decoration:underline;">Unsubscribe</a></p>
  </div></body></html>`;
}

// Emails that unsubscribed from UHT mail (contacts.is_subscribed_email = 0
// or any email_list_contacts row inactive - both are set by the public
// /unsubscribe flow). Blast-style sends skip them; transactional emails
// (payment confirmations, codes a family asked for) do not check this.
async function unsubscribedSet(db: any, emails: any[]): Promise<Set<string>> {
  const out = new Set<string>();
  const uniq = [...new Set(emails.map(e => String(e || '').trim().toLowerCase()).filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 50) {
    const chunk = uniq.slice(i, i + 50);
    const ph = chunk.map(() => '?').join(',');
    try {
      const r1 = await db.prepare(`SELECT LOWER(email) as em FROM contacts WHERE is_subscribed_email = 0 AND LOWER(email) IN (${ph})`).bind(...chunk).all();
      for (const row of (r1.results || [])) out.add(String(row.em));
      const r2 = await db.prepare(`SELECT DISTINCT LOWER(email) as em FROM email_list_contacts WHERE is_active = 0 AND LOWER(email) IN (${ph})`).bind(...chunk).all();
      for (const row of (r2.results || [])) out.add(String(row.em));
    } catch {}
  }
  return out;
}

// Past events a star could have been earned at (for the claim dropdown)
lightsOutRoutes.get('/events', async (c) => {
  const rows = await c.env.DB.prepare(`
    SELECT id, name, start_date FROM events
    WHERE status NOT IN ('draft', 'cancelled')
      AND date(COALESCE(end_date, start_date)) <= date('now')
      AND EXISTS (SELECT 1 FROM games g JOIN game_three_stars ts ON ts.game_id = g.id WHERE g.event_id = events.id)
    ORDER BY start_date DESC
  `).all<any>();
  return c.json({ success: true, data: rows.results || [] });
});

// Goalie caps per division (Chad, Nov 2026): Mite 6, Squirt 8 (full at
// launch), Pee Wee 8, Bantam 6, Midget uncapped. When a division's PAID
// goalie count reaches its cap, new goalie registrations for those birth
// years go to a free waitlist instead of checkout. The gate is live-count
// based, so sending a waitlisted family an invite code - or a refund -
// reopens checkout automatically. Staff invite codes always pass.
// SOLD OUT (Chad, Nov 23 2026): every spot claimed in 7 days. New
// registrations are closed at the API so no stale page or old email link can
// start a checkout. Balance payments for existing deposits still work
// (GET /balance/:id is untouched). Flip to false to reopen checkout - e.g.
// when the second location is announced.
const SOLD_OUT = true; // St. Louis only - Chicago is open (see LOCATIONS)

// TWO LOCATIONS (Nov 2026): St. Louis sold out in 7 days; Chicago is the
// second location. One table holds both - rows carry location ('stl' or
// 'chicago', old rows default to stl). Each location has its own landing
// page, sold-out flag, and goalie caps; prices and rules are identical.
type LocKey = 'stl' | 'chicago';
const LOCATIONS: Record<LocKey, {
  key: LocKey; label: string; page: string; soldOut: boolean;
  whenWhere: string;      // email phrase: "June 11-13, 2027 in St. Louis"
  stripeCity: string;     // Stripe line-item description city
  productSuffix: string;  // Stripe product name suffix
}> = {
  stl: {
    key: 'stl', label: 'St. Louis', soldOut: SOLD_OUT,
    page: 'https://ultimatetournaments.com/lights-out/st-louis/',
    whenWhere: 'June 11-13, 2027 in St. Louis',
    stripeCity: 'St. Louis, MO',
    productSuffix: '',
  },
  chicago: {
    key: 'chicago', label: 'Chicago', soldOut: false,
    page: 'https://ultimatetournaments.com/lights-out/chicago/',
    whenWhere: 'June 4-6, 2027 in Rosemont (Chicago), IL - rink announced soon',
    stripeCity: 'Chicago, IL',
    productSuffix: ' - Chicago',
  },
};
// PRIVATE REGISTER LINKS (Chad, 12/8/26): a standing per-city key that
// bypasses the sold-out gate and the star/invite-code requirement, for
// hand-picked families. The link lives on the admin dashboard; rotate a key
// here if one leaks (old links die instantly).
const PRIVATE_KEYS: Record<LocKey, string> = {
  stl: 'GLOW-PRIV-STL-K4T7M2X9',
  chicago: 'GLOW-PRIV-CHI-W9R3D8J4',
};
const privatePageUrl = (loc: LocKey) =>
  `https://ultimatetournaments.com/lights-out/private/?city=${loc}&key=${PRIVATE_KEYS[loc]}`;

const locOf = (v?: string | null): typeof LOCATIONS[LocKey] => (v === 'chicago' ? LOCATIONS.chicago : LOCATIONS.stl);

const GOALIE_CAPS: { div: string; min: number; max: number; cap: number }[] = [
  { div: 'Mite', min: 2018, max: 2023, cap: 6 },
  { div: 'Squirt', min: 2016, max: 2017, cap: 8 },
  { div: 'Pee Wee', min: 2014, max: 2015, cap: 8 },
  { div: 'Bantam', min: 2012, max: 2013, cap: 6 },
];
const goalieCapFor = (birthYear?: string | null, position?: string | null) => {
  if (String(position || '').trim().toLowerCase() !== 'goalie') return null;
  const y = parseInt(String(birthYear || '').trim(), 10);
  if (!y || isNaN(y)) return null;
  return GOALIE_CAPS.find(g => y >= g.min && y <= g.max) || null;
};

// Skater caps per division, CHICAGO only (Johnny via Chad, 12/15/26):
// 36 forwards and 24 defensemen per division - four teams of 9F + 6D.
// Midget stays uncapped, same as goalies. The gate works exactly like the
// goalie caps: paid rows (pending/approved) hold the spots, so a refund or
// denial reopens checkout automatically, and families at a full position
// join the same free waitlist (status goalie_waitlist, real position kept).
// Staff-issued invite codes always pass - exceptions stay a staff call.
const SKATER_CAPS: Record<'F' | 'D', { cap: number; word: string }> = {
  F: { cap: 36, word: 'forward' },
  D: { cap: 24, word: 'defenseman' },
};
const skaterCapFor = (locKey: LocKey, birthYear?: string | null, position?: string | null) => {
  if (locKey !== 'chicago') return null;
  const p = String(position || '').trim().toUpperCase();
  const pos = p.startsWith('F') ? ('F' as const) : p.startsWith('D') ? ('D' as const) : null;
  if (!pos) return null;
  const y = parseInt(String(birthYear || '').trim(), 10);
  if (!y || isNaN(y)) return null;
  const d = GOALIE_CAPS.find(g => y >= g.min && y <= g.max); // same division table
  if (!d) return null;
  return { div: d.div, min: d.min, max: d.max, pos, cap: SKATER_CAPS[pos].cap, word: SKATER_CAPS[pos].word };
};
const skaterSpotsHeld = async (db: D1Database, locKey: LocKey, scap: { min: number; max: number; pos: string }) => {
  const held = await db.prepare(`
    SELECT COUNT(*) as n FROM lights_out_registrations
    WHERE UPPER(position) LIKE ? AND status IN ('pending', 'approved')
      AND COALESCE(location,'stl') = ?
      AND CAST(birth_year AS INTEGER) BETWEEN ? AND ?
  `).bind(`${scap.pos}%`, locKey, scap.min, scap.max).first<any>();
  return (held?.n || 0) as number;
};

const registerSchema = z.object({
  playerName: z.string().min(2).max(80),
  jerseyNumber: z.string().max(10).optional(),
  teamName: z.string().min(2).max(120),
  // One door or the other: the event where the star was earned, or an
  // approved invite code from a reviewed request
  starEventId: z.string().min(8).optional(),
  inviteCode: z.string().min(4).max(20).optional(),
  birthYear: z.string().max(8).optional(),
  position: z.string().max(20).optional(),
  jerseySize: z.string().max(20).optional(),
  teeSize: z.string().max(20).optional(),
  parentName: z.string().min(2).max(80),
  email: z.string().email(),
  phone: z.string().max(30).optional(),
  payType: z.enum(['full', 'deposit']).default('full'),
  location: z.enum(['stl', 'chicago']).optional(),
  privateKey: z.string().max(40).optional(),
}).refine(b => b.starEventId || b.inviteCode || b.privateKey, { message: 'Pick the event where the star was earned, or enter your invite code.' });

// Invite requests from players WITHOUT a Three Stars selection — stored for
// staff review, no payment. First spots always go to star earners.
const inviteRequestSchema = z.object({
  playerName: z.string().min(2).max(80),
  teamName: z.string().min(2).max(120),
  birthYear: z.string().max(8).optional(),
  position: z.string().max(20).optional(),
  parentName: z.string().min(2).max(80),
  email: z.string().email(),
  phone: z.string().max(30).optional(),
  reason: z.string().max(2500).optional(),
  location: z.enum(['stl', 'chicago']).optional(),
});

lightsOutRoutes.post('/request-invite', zValidator('json', inviteRequestSchema), async (c) => {
  const b = c.req.valid('json');
  const db = c.env.DB;
  const loc = locOf(b.location);
  const id = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO lights_out_registrations (id, player_name, team_name, star_event_id, birth_year, position, parent_name, email, phone, status, star_verified, notes, location)
    VALUES (?, ?, ?, 'invite-request', ?, ?, ?, ?, ?, 'invite_requested', 0, ?, ?)
  `).bind(id, b.playerName.trim(), b.teamName.trim(), b.birthYear || null, b.position || null,
    b.parentName.trim(), b.email.trim().toLowerCase(), b.phone || null,
    b.reason ? `Invite request: ${b.reason.trim()}` : 'Invite request (no star)', loc.key).run();

  await sendEmail(c.env, b.email.trim(), 'We got your Lights Out invite request',
    emailShell(`
      <h2 style="margin:0 0 14px;color:#39ff14;font-size:19px;">Request received</h2>
      <p style="margin:0 0 14px;">Hi ${b.parentName.trim()},</p>
      <p style="margin:0 0 14px;">We have your invite request for <b style="color:#7fd8ff;">${b.playerName.trim()}</b> for the Lights Out Invitational, ${locOf(b.location).whenWhere} - thank you for putting their name in.</p>
      <p style="margin:0 0 14px;">We read every single request. Some of the best players on the ice never show up on a scoresheet - shutdown defensemen, grinders, goalies who steal games - and that is exactly why the request list exists.</p>
      <p style="margin:0 0 14px;">Here is how it works: Three Stars winners get the first spots, and as the roster comes together we go straight to the request list to fill it out. We will email you either way, so you will never be left guessing.</p>
      <p style="margin:0 0 0;">And of course, a Three Stars selection at any UHT event this season is an automatic invite - so keep ${b.playerName.trim().split(' ')[0]} skating.</p>
    `, logoFor(loc)));
  await sendEmail(c.env, 'johnny@ultimatetournaments.com', `Lights Out ${loc.key === 'chicago' ? 'CHICAGO ' : ''}INVITE REQUEST: ${b.playerName.trim()} (${b.teamName.trim()})`,
    emailShell(`
      <p style="margin:0 0 6px;">Player: <b>${b.playerName.trim()}</b> (${b.birthYear || 'birth year n/a'}, ${b.position || 'position n/a'})</p>
      <p style="margin:0 0 6px;">Team: ${b.teamName.trim()}</p>
      <p style="margin:0 0 6px;">Parent: ${b.parentName.trim()} - ${b.email.trim()} ${b.phone ? '- ' + b.phone : ''}</p>
      ${b.reason ? `<p style="margin:0 0 6px;">Why: ${b.reason.trim()}</p>` : ''}
      <p style="margin:10px 0 0;color:#7fd8ff;">No star on record - review in the admin Lights Out requests list.</p>
    `, logoFor(loc)));
  return c.json({ success: true, data: { id } });
});

// Goalie waitlist - a division's goalie spots are at cap, so the family
// joins this free list instead of paying. When a spot opens, staff sends an
// invite code from the admin panel (goalie_waitlist -> invite_approved) and
// the code unlocks the normal register form.
lightsOutRoutes.post('/goalie-waitlist', zValidator('json', inviteRequestSchema), async (c) => {
  const b = c.req.valid('json');
  const db = c.env.DB;
  const loc = locOf(b.location);
  // One waitlist entry per player + email per location, quietly idempotent
  const dup = await db.prepare(
    `SELECT id FROM lights_out_registrations WHERE status = 'goalie_waitlist' AND COALESCE(location,'stl') = ? AND LOWER(player_name) = LOWER(?) AND LOWER(email) = LOWER(?)`
  ).bind(loc.key, b.playerName.trim(), b.email.trim()).first<any>();
  if (dup) return c.json({ success: true, data: { id: dup.id, already: true } });

  // Position caps share this waitlist (12/15/26): Chicago forwards and
  // defensemen at a full position land here too, real position kept so
  // staff sees who plays what when a spot opens.
  const posRaw = String(b.position || 'Goalie').trim() || 'Goalie';
  const pk = posRaw.toUpperCase()[0];
  const posWord = pk === 'F' ? 'forward' : pk === 'D' ? 'defense' : 'goalie';
  const posName = pk === 'F' ? 'Forward' : pk === 'D' ? 'Defense' : 'Goalie';
  const id = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO lights_out_registrations (id, player_name, team_name, star_event_id, birth_year, position, parent_name, email, phone, status, star_verified, notes, location)
    VALUES (?, ?, ?, 'goalie-waitlist', ?, ?, ?, ?, ?, 'goalie_waitlist', 0, ?, ?)
  `).bind(id, b.playerName.trim(), b.teamName.trim(), b.birthYear || null, posName,
    b.parentName.trim(), b.email.trim().toLowerCase(), b.phone || null,
    `${posName} waitlist - division ${posWord} spots at cap`, loc.key).run();

  const first = b.playerName.trim().split(' ')[0];
  await sendEmail(c.env, b.email.trim(), `${b.playerName.trim()} is on the Lights Out ${posWord} waitlist`,
    emailShell(`
      <h2 style="margin:0 0 14px;color:#39ff14;font-size:19px;">You are on the ${posWord} waitlist</h2>
      <p style="margin:0 0 14px;">Hi ${b.parentName.trim()},</p>
      <p style="margin:0 0 14px;">${posName} spots for ${first}'s age group are completely full - that is how fast this event is moving. <b style="color:#7fd8ff;">${b.playerName.trim()}</b> is officially on the ${posWord} waitlist for the Lights Out Invitational, ${loc.whenWhere}.</p>
      <p style="margin:0 0 14px;">No payment was taken and there is nothing else you need to do. The moment a ${posWord} spot opens, we email you a single-use invite code - codes go out in waitlist order, and the spot is claimed when payment is made.</p>
      <p style="margin:0;">${pk === 'G' ? `Keep ${first} in the crease. We hope to see those pads under the glow.` : `Keep ${first} skating. We hope to see them under the glow.`}</p>
    `, logoFor(loc)));
  await sendEmail(c.env, 'johnny@ultimatetournaments.com', `Lights Out ${loc.key === 'chicago' ? 'CHICAGO ' : ''}${posWord.toUpperCase()} WAITLIST: ${b.playerName.trim()} (${b.teamName.trim()})`,
    emailShell(`
      <p style="margin:0 0 6px;">Player: <b>${b.playerName.trim()}</b> (${b.birthYear || 'birth year n/a'}, ${posName})</p>
      <p style="margin:0 0 6px;">Team: ${b.teamName.trim()}</p>
      <p style="margin:0 0 6px;">Parent: ${b.parentName.trim()} - ${b.email.trim()} ${b.phone ? '- ' + b.phone : ''}</p>
      <p style="margin:10px 0 0;color:#7fd8ff;">Division ${posWord} spots are at cap. When one opens, use Spot Opened + Send Code on the admin Lights Out page (waitlist filter).</p>
    `, logoFor(loc)));
  return c.json({ success: true, data: { id } });
});

// Sold-out waitlist - the event filled in 7 days, so families pick their
// age level and get in line. If a spot opens, or when the second location
// is announced (targeting the next 2 weeks), the waitlist hears first and
// registers first. No payment, idempotent per player + email.
const AGE_LEVELS = ['Mite', 'Squirt', 'Pee Wee', 'Bantam', 'Midget'] as const;
const waitlistSchema = z.object({
  playerName: z.string().min(2).max(80),
  ageLevel: z.enum(AGE_LEVELS),
  teamName: z.string().max(120).optional(),
  position: z.string().max(20).optional(),
  parentName: z.string().min(2).max(80),
  email: z.string().email(),
  phone: z.string().max(30).optional(),
});

lightsOutRoutes.post('/waitlist', zValidator('json', waitlistSchema), async (c) => {
  const b = c.req.valid('json');
  const db = c.env.DB;
  const dup = await db.prepare(
    `SELECT id FROM lights_out_registrations WHERE status = 'waitlist' AND LOWER(player_name) = LOWER(?) AND LOWER(email) = LOWER(?)`
  ).bind(b.playerName.trim(), b.email.trim()).first<any>();
  if (dup) return c.json({ success: true, data: { id: dup.id, already: true } });

  const id = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO lights_out_registrations (id, player_name, team_name, star_event_id, age_level, position, parent_name, email, phone, status, star_verified, notes)
    VALUES (?, ?, ?, 'waitlist', ?, ?, ?, ?, ?, 'waitlist', 0, 'Sold-out waitlist - event filled in 7 days')
  `).bind(id, b.playerName.trim(), b.teamName?.trim() || '', b.ageLevel, b.position || null,
    b.parentName.trim(), b.email.trim().toLowerCase(), b.phone || null).run();

  const first = b.playerName.trim().split(' ')[0];
  await sendEmail(c.env, b.email.trim(), `${b.playerName.trim()} is on the Lights Out waitlist`,
    emailShell(`
      <h2 style="margin:0 0 14px;color:#39ff14;font-size:19px;">You are on the waitlist</h2>
      <p style="margin:0 0 14px;">Hi ${b.parentName.trim()},</p>
      <p style="margin:0 0 14px;">The Lights Out Invitational <b style="color:#ffb84d;">sold out in 7 days</b> - every single spot claimed. <b style="color:#7fd8ff;">${b.playerName.trim()}</b> is now officially on the waitlist for the ${b.ageLevel} age level.</p>
      <p style="margin:0 0 14px;">Here is the exciting part: the <b style="color:#7fd8ff;">second location is official</b> - and because you are on the waitlist, the full announcement is landing in your inbox right now, in a separate email, with the register link.</p>
      <p style="margin:0 0 14px;">No payment was taken for the waitlist. If a spot opens in ${first}'s age level, you will also hear from us first.</p>
      <p style="margin:0;">Keep ${first} skating. We hope to see them under the glow in June.</p>
    `));
  // The waitlist's promise is already due: Chicago is live, so every new
  // waitlist joiner gets the announcement immediately and is stamped so
  // the admin blast never double-sends them.
  try {
    const m = chicagoEmail({ player_name: b.playerName.trim(), parent_name: b.parentName.trim() });
    await sendEmail(c.env, b.email.trim(), m.subject, m.html);
    await db.prepare(`UPDATE lights_out_registrations SET chicago_invite_sent_at = datetime('now') WHERE id = ?`).bind(id).run();
  } catch {}
  await sendEmail(c.env, 'johnny@ultimatetournaments.com', `Lights Out WAITLIST: ${b.playerName.trim()} (${b.ageLevel})`,
    emailShell(`
      <p style="margin:0 0 6px;">Player: <b>${b.playerName.trim()}</b> (${b.ageLevel}${b.position ? ', ' + b.position : ''})</p>
      ${b.teamName?.trim() ? `<p style="margin:0 0 6px;">Team: ${b.teamName.trim()}</p>` : ''}
      <p style="margin:0 0 6px;">Parent: ${b.parentName.trim()} - ${b.email.trim()} ${b.phone ? '- ' + b.phone : ''}</p>
      <p style="margin:10px 0 0;color:#7fd8ff;">Sold-out waitlist entry - see the Waitlist filter on the admin Lights Out page.</p>
    `));
  return c.json({ success: true, data: { id } });
});

lightsOutRoutes.post('/register', zValidator('json', registerSchema), async (c) => {
  const b = c.req.valid('json');
  const loc = locOf(b.location);
  const viaPrivate = !!b.privateKey;
  if (viaPrivate && b.privateKey !== PRIVATE_KEYS[loc.key]) {
    return c.json({ success: false, error: 'This private link is not valid anymore. Reply to the email that sent it and we will get you a fresh one.' }, 403);
  }
  if (loc.soldOut && !viaPrivate) {
    return c.json({
      success: false, soldOut: true,
      error: 'The Lights Out Invitational is completely SOLD OUT - every spot was claimed in 7 days. Join the waitlist: if a spot opens or our second location is announced, the waitlist gets the first opportunity to register.',
    }, 409);
  }
  const db = c.env.DB;

  let id: string;
  let starHit: any = null;
  const isDeposit = b.payType === 'deposit';
  const chargeCents = isDeposit ? LIGHTS_OUT_DEPOSIT_CENTS : LIGHTS_OUT_PRICE_CENTS;

  if (b.inviteCode && !b.starEventId) {
    // Approved-invite path: the code was issued by staff on a reviewed
    // request. Reuse that row so the approval trail stays intact.
    const inv = await db.prepare(
      `SELECT id, status, paid_at FROM lights_out_registrations WHERE UPPER(invite_code) = UPPER(?)`
    ).bind(b.inviteCode.trim()).first<any>();
    if (!inv) return c.json({ success: false, error: 'That invite code is not valid. Check the code in your approval email, or reply to it and we will help.' }, 400);
    if (inv.paid_at) return c.json({ success: false, error: 'This invite code has already been used. Reach out if that does not sound right.' }, 409);
    id = inv.id;
    await db.prepare(`
      UPDATE lights_out_registrations
      SET player_name = ?, jersey_number = ?, team_name = ?, birth_year = ?, position = ?,
          parent_name = ?, email = ?, phone = ?, status = 'pending_payment', payment_plan = ?,
          location = ?
      WHERE id = ?
    `).bind(b.playerName.trim(), b.jerseyNumber || null, b.teamName.trim(), b.birthYear || null,
      b.position || null, b.parentName.trim(), b.email.trim().toLowerCase(), b.phone || null, b.payType,
      // The page the code is redeemed on decides the event: a code issued for
      // St. Louis that staff later points at Chicago just works there
      loc.key, id).run();
  } else if (viaPrivate && !b.starEventId) {
    // Private-link path: staff invited this family directly. No star or
    // code required; goalie caps still hold (they protect the event format).
    const gcap = goalieCapFor(b.birthYear, b.position);
    if (gcap) {
      const held = await db.prepare(`
        SELECT COUNT(*) as n FROM lights_out_registrations
        WHERE position = 'Goalie' AND status IN ('pending', 'approved')
          AND COALESCE(location,'stl') = ?
          AND CAST(birth_year AS INTEGER) BETWEEN ? AND ?
      `).bind(loc.key, gcap.min, gcap.max).first<any>();
      if ((held?.n || 0) >= gcap.cap) {
        return c.json({
          success: false,
          goalieWaitlist: true,
          error: `${gcap.div} goalie spots are sold out even on the private list - reply to the email that sent you this link and we will sort it out.`,
        }, 409);
      }
    }
    const scapPriv = skaterCapFor(loc.key, b.birthYear, b.position);
    if (scapPriv && (await skaterSpotsHeld(db, loc.key, scapPriv)) >= scapPriv.cap) {
      return c.json({
        success: false,
        goalieWaitlist: true, // older cached pages key on this flag for the waitlist offer
        skaterWaitlist: true,
        error: `${scapPriv.div} ${scapPriv.word} spots are sold out even on the private list - reply to the email that sent you this link and we will sort it out.`,
      }, 409);
    }
    const dup = await db.prepare(
      `SELECT id, status FROM lights_out_registrations WHERE LOWER(player_name) = LOWER(?) AND LOWER(email) = LOWER(?) AND COALESCE(location,'stl') = ? AND status != 'denied'`
    ).bind(b.playerName.trim(), b.email.trim(), loc.key).first<any>();
    if (dup && dup.status !== 'pending_payment') {
      return c.json({ success: false, error: 'This player is already registered. Check your email, or reach out and we will help.' }, 409);
    }
    if (dup) await db.prepare('DELETE FROM lights_out_registrations WHERE id = ?').bind(dup.id).run();

    id = crypto.randomUUID().replace(/-/g, '');
    await db.prepare(`
      INSERT INTO lights_out_registrations (id, player_name, jersey_number, team_name, star_event_id, birth_year, position, jersey_size, tee_size, parent_name, email, phone, status, star_verified, payment_plan, location, notes)
      VALUES (?, ?, ?, ?, 'private-link', ?, ?, ?, ?, ?, ?, ?, 'pending_payment', 1, ?, ?, 'Private link registration')
    `).bind(id, b.playerName.trim(), (b.jerseyNumber || '').replace(/[^0-9]/g, '').slice(0, 2) || null, b.teamName.trim(), b.birthYear || null,
      b.position || null, b.jerseySize || null, b.teeSize || null, b.parentName.trim(), b.email.trim().toLowerCase(), b.phone || null, b.payType, loc.key).run();
  } else {
    // Goalie cap: paid goalies hold the spots. A full division never
    // reaches Stripe - the frontend flips into waitlist mode instead.
    const gcap = goalieCapFor(b.birthYear, b.position);
    if (gcap) {
      const held = await db.prepare(`
        SELECT COUNT(*) as n FROM lights_out_registrations
        WHERE position = 'Goalie' AND status IN ('pending', 'approved')
          AND COALESCE(location,'stl') = ?
          AND CAST(birth_year AS INTEGER) BETWEEN ? AND ?
      `).bind(loc.key, gcap.min, gcap.max).first<any>();
      if ((held?.n || 0) >= gcap.cap) {
        return c.json({
          success: false,
          goalieWaitlist: true,
          error: `${gcap.div} goalie spots are sold out. Join the free goalie waitlist and we will email you an invite code the moment a spot opens.`,
        }, 409);
      }
    }
    const scap = skaterCapFor(loc.key, b.birthYear, b.position);
    if (scap && (await skaterSpotsHeld(db, loc.key, scap)) >= scap.cap) {
      return c.json({
        success: false,
        goalieWaitlist: true, // older cached pages key on this flag for the waitlist offer
        skaterWaitlist: true,
        error: `${scap.div} ${scap.word} spots are sold out. Join the free waitlist and we will email you an invite code the moment a spot opens.`,
      }, 409);
    }
    const ev = await db.prepare('SELECT id, name FROM events WHERE id = ?').bind(b.starEventId).first<any>();
    if (!ev) return c.json({ success: false, error: 'Unknown event' }, 400);

    const dup = await db.prepare(
      `SELECT id, status FROM lights_out_registrations WHERE LOWER(player_name) = LOWER(?) AND star_event_id = ? AND COALESCE(location,'stl') = ? AND status != 'denied'`
    ).bind(b.playerName.trim(), b.starEventId, loc.key).first<any>();
    if (dup && dup.status !== 'pending_payment') {
      return c.json({ success: false, error: 'This player is already registered. Check your email, or reach out and we will help.' }, 409);
    }
    // An abandoned checkout should never block the family from trying again
    if (dup) await db.prepare('DELETE FROM lights_out_registrations WHERE id = ?').bind(dup.id).run();

    // Check the star claim against the scoresheets (last-name match is enough
    // for the admin signal; parents sometimes enter a nickname first name)
    const parts = b.playerName.trim().split(/\s+/);
    const lastName = parts[parts.length - 1];
    starHit = await db.prepare(`
      SELECT 1 as x FROM game_three_stars ts JOIN games g ON g.id = ts.game_id
      WHERE g.event_id = ? AND (LOWER(ts.player_name) = LOWER(?) OR LOWER(ts.player_name) LIKE LOWER(?))
      LIMIT 1
    `).bind(b.starEventId, b.playerName.trim(), `% ${lastName}`).first<any>();

    id = crypto.randomUUID().replace(/-/g, '');
    await db.prepare(`
      INSERT INTO lights_out_registrations (id, player_name, jersey_number, team_name, star_event_id, birth_year, position, jersey_size, tee_size, parent_name, email, phone, status, star_verified, payment_plan, location)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', ?, ?, ?)
    `).bind(id, b.playerName.trim(), (b.jerseyNumber || '').replace(/[^0-9]/g, '').slice(0, 2) || null, b.teamName.trim(), b.starEventId, b.birthYear || null,
      b.position || null, b.jerseySize || null, b.teeSize || null, b.parentName.trim(), b.email.trim().toLowerCase(), b.phone || null, starHit ? 1 : 0, b.payType, loc.key).run();
  }

  // $550 in full or a $200 non-refundable deposit, through Stripe Checkout
  const stripeResponse = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${c.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      'mode': 'payment',
      'success_url': `${loc.page}?reg=${id}&session_id={CHECKOUT_SESSION_ID}`,
      'cancel_url': `${loc.page}?cancelled=1`,
      'customer_email': b.email.trim().toLowerCase(),
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': String(chargeCents),
      'line_items[0][price_data][product_data][name]': isDeposit ? `Lights Out Invitational${loc.productSuffix} - $200 Non-Refundable Deposit` : `Lights Out Invitational${loc.productSuffix} - Player Registration (Paid in Full)`,
      'line_items[0][price_data][product_data][description]': `${b.playerName.trim()} · ${loc.stripeCity} · jerseys, stick, puck, tee and duffle included${isDeposit ? ' · $350 balance due before the event' : ''}`,
      'line_items[0][quantity]': '1',
      'metadata[lights_out_reg_id]': id,
      'metadata[player_name]': b.playerName.trim(),
      'payment_intent_data[metadata][lights_out_reg_id]': id,
      'payment_intent_data[metadata][player_name]': b.playerName.trim(),
      // Shows as the payment description in the Stripe dashboard list, so
      // staff can match a charge to a player at a glance
      'payment_intent_data[description]': `Lights Out${loc.productSuffix} - ${b.playerName.trim()} (${isDeposit ? 'deposit' : 'full'})`,
    }).toString(),
  });
  const session = await stripeResponse.json() as any;
  if (!stripeResponse.ok || !session?.url) {
    await db.prepare('DELETE FROM lights_out_registrations WHERE id = ?').bind(id).run();
    return c.json({ success: false, error: 'Could not start checkout - please try again.' }, 500);
  }
  await db.prepare('UPDATE lights_out_registrations SET stripe_session_id = ? WHERE id = ?').bind(session.id, id).run();

  return c.json({ success: true, data: { id, checkoutUrl: session.url, starVerified: !!starHit } });
});

// Success-URL verification: confirm the Stripe session really paid, then
// mark the registration paid (idempotent) and send the emails.
lightsOutRoutes.get('/register/:id/verify', async (c) => {
  const id = c.req.param('id');
  const sessionId = c.req.query('session_id') || '';
  const db = c.env.DB;

  const row = await db.prepare(`
    SELECT lr.*, e.name as star_event_name FROM lights_out_registrations lr
    LEFT JOIN events e ON e.id = lr.star_event_id WHERE lr.id = ?
  `).bind(id).first<any>();
  if (!row) return c.json({ success: false, error: 'Not found' }, 404);
  if (row.paid_at) return c.json({ success: true, data: { alreadyPaid: true } });
  if (!sessionId) return c.json({ success: false, error: 'Session mismatch' }, 400);

  const sres = await fetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}`, {
    headers: { Authorization: `Bearer ${c.env.STRIPE_SECRET_KEY}` },
  });
  const session = await sres.json() as any;
  // A double-submit can leave a newer unpaid session id on the row while
  // the family pays the first one. The paid session's metadata names the
  // registration it was created for, so trust that over the stored id.
  if (sessionId !== row.stripe_session_id && session?.metadata?.lights_out_reg_id !== id) {
    return c.json({ success: false, error: 'Session mismatch' }, 400);
  }
  if (!sres.ok || session.payment_status !== 'paid') {
    return c.json({ success: false, error: 'Payment not completed' }, 402);
  }

  const paidCents = session.amount_total || (row.payment_plan === 'deposit' ? LIGHTS_OUT_DEPOSIT_CENTS : LIGHTS_OUT_PRICE_CENTS);
  const isDeposit = row.payment_plan === 'deposit';
  const balanceCents = Math.max(0, LIGHTS_OUT_PRICE_CENTS - paidCents);
  await db.prepare(`
    UPDATE lights_out_registrations
    SET status = 'pending', amount_paid_cents = ?, paid_at = datetime('now')
    WHERE id = ? AND paid_at IS NULL
  `).bind(paidCents, id).run();

  await sendEmail(c.env, row.email, 'Payment received - Lights Out Invitational',
    emailShell(`
      <p style="margin:0 0 14px;font-size:17px;font-weight:bold;color:#ffffff;">Payment received. ${row.player_name} is almost in.</p>
      <p style="margin:0 0 14px;">We have your <b style="color:#39ff14;">$${(paidCents / 100).toFixed(0)} ${isDeposit ? 'non-refundable deposit' : 'paid-in-full registration'}</b> for the <b style="color:#39ff14;">Lights Out Invitational</b>, claimed on a Three Stars selection at ${row.star_event_name || 'a UHT event'}.</p>
      ${isDeposit ? `<p style="margin:0 0 14px;">The remaining <b style="color:#7fd8ff;">$${(balanceCents / 100).toFixed(0)} balance</b> is due before the event - we will send a payment link with the event details.</p>` : ''}
      <p style="margin:0 0 14px;">Our team is confirming the star against the official scoresheets now - the final invite confirmation lands in this inbox shortly, followed by rink details and team placement.</p>
      <p style="margin:0;color:#7fd8ff;">The lights go out soon.</p>
    `, logoFor(locOf(row.location))));

  await sendEmail(c.env, 'johnny@ultimatetournaments.com', `Lights Out ${locOf(row.location).key === 'chicago' ? 'CHICAGO ' : ''}PAID registration: ${row.player_name} ($${(paidCents / 100).toFixed(0)}${isDeposit ? ' deposit' : ' full'})`,
    emailShell(`
      <p style="margin:0 0 12px;font-weight:bold;color:#fff;">New PAID Lights Out registration</p>
      <p style="margin:0 0 4px;">Player: <b>${row.player_name}</b> ${row.jersey_number ? `#${row.jersey_number}` : ''}</p>
      <p style="margin:0 0 4px;">Team: ${row.team_name}</p>
      <p style="margin:0 0 4px;">Star event: ${row.star_event_name || row.star_event_id}</p>
      <p style="margin:0 0 4px;">Star found on scoresheets: <b style="color:${row.star_verified ? '#39ff14' : '#ff6b6b'}">${row.star_verified ? 'YES' : 'NOT FOUND'}</b></p>
      <p style="margin:0 0 4px;">Paid: <b style="color:#39ff14;">$${(paidCents / 100).toFixed(2)}</b> (${isDeposit ? 'DEPOSIT - $' + (balanceCents / 100).toFixed(0) + ' balance due' : 'PAID IN FULL'})</p>
      <p style="margin:0 0 4px;">Parent: ${row.parent_name} · ${row.email}${row.phone ? ` · ${row.phone}` : ''}</p>
      <p style="margin:12px 0 0;">Confirm the invite at ultimatetournaments.com/admin/lights-out</p>
    `, logoFor(locOf(row.location))));

  return c.json({ success: true, data: { paid: true } });
});

// --- Admin ---

// Swag item tracker: every giveaway item with its order status and
// tracking. Total-to-order is computed live from paid registrations
// (qty_per_player x paid count), so it tracks sellout/refunds on its own.
// Seeded once from the invoice's item list; items can be added later.
const SWAG_SEED: [string, number][] = [
  ['Custom Glow Jerseys (home + away)', 2],
  ['Glow T-Shirt', 1],
  ['UHT Duffle Bag', 1],
  ['Custom Glow UHT Puck', 1],
  ['Collector Stick', 1],
  ['Custom Trading Cards', 1],
  ['Trading Card Binder', 1],
  ['Custom Lights Out Ring', 1],
  ['Lights Out Blanket', 1],
  ['Bag Tag', 1],
];

// Missing-size nudge: every paid player with no jersey size on the new
// chart gets a reminder with their personal size link. Covers both the
// re-pick group (old size snapshotted) and never-picked. Transactional.
// Same-day dedupe via missing_size_email_sent_at so a double click never
// double-sends, but the button works again on a later day.
lightsOutRoutes.post('/admin/missing-size-emails', async (c) => {
  if (c.req.query('key') !== 'uht-coaches-2026') return c.json({ success: false, error: 'Nope' }, 403);
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN missing_size_email_sent_at TEXT').run(); } catch {}

  const pending = () => db.prepare(`
    SELECT id, player_name, parent_name, email, jersey_size_old FROM lights_out_registrations
    WHERE status NOT LIKE 'invite_%' AND status NOT IN ('refunded', 'waitlist', 'goalie_waitlist')
      AND COALESCE(amount_paid_cents, 0) > 0 AND (jersey_size IS NULL OR jersey_size = '')
      AND email IS NOT NULL AND email != ''
      AND (missing_size_email_sent_at IS NULL OR date(missing_size_email_sent_at) < date('now'))
    ORDER BY created_at, id
  `).all<any>();

  if (c.req.query('dry')) {
    const rows = (await pending()).results || [];
    return c.json({ success: true, data: { remaining: rows.length } });
  }

  const nudgeEmail = (row: any) => {
    const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
    return {
      subject: `Action needed - ${row.player_name} still needs a jersey size for Lights Out`,
      html: emailShell(`
        <h2 style="margin:0 0 14px;color:#39ff14;font-size:19px;">One quick thing for ${first}'s jerseys</h2>
        <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
        <p style="margin:0 0 14px;"><b style="color:#7fd8ff;">${row.player_name}</b> is locked in for the Lights Out Invitational - but we still do not have a <b style="color:#ffb84d;">jersey size</b> on file, and the custom glow jerseys are ordered per player.</p>
        ${row.jersey_size_old ? `<p style="margin:0 0 14px;">We switched to the manufacturer's real size chart (with exact measurements in inches), so your earlier pick of <b>${row.jersey_size_old}</b> needs a quick re-pick on the new chart - it takes about 30 seconds.</p>` : `<p style="margin:0 0 14px;">Picking takes about 30 seconds - the chart shows exact measurements in inches, so you can match a jersey that fits well today.</p>`}
        <p style="margin:0 0 16px;text-align:center;">
          <a href="https://ultimatetournaments.com/lights-out/size?id=${row.id}" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">PICK ${first.toUpperCase()}'S SIZES NOW</a>
        </p>
        <p style="margin:0;">The jersey order goes to the manufacturer soon - without a size on file we would have to guess, and nobody wants a guessed jersey. Thank you!</p>
      `, logoFor(locOf(row.location))),
    };
  };

  const batch = Math.min(parseInt(c.req.query('batch') || '30', 10) || 30, 40);
  const rows = ((await pending()).results || []).slice(0, batch);
  let sent = 0;
  for (const row of rows) {
    const m = nudgeEmail(row);
    await sendEmail(c.env, row.email, m.subject, m.html);
    await db.prepare(`UPDATE lights_out_registrations SET missing_size_email_sent_at = datetime('now') WHERE id = ?`).bind(row.id).run();
    sent++;
    await new Promise(res => setTimeout(res, 650));
  }
  const left = ((await pending()).results || []).length;
  if (sent > 0 && left === 0) {
    await sendEmail(c.env, 'johnny@ultimatetournaments.com', 'Lights Out: missing-size nudge sent to every family without a jersey size',
      emailShell(`<p style="margin:0;">Every paid family still missing a jersey size got the reminder with their personal size link. The Jerseys tab counter on the admin page counts down as they pick.</p>`));
  }
  return c.json({ success: true, data: { sent, remaining: left } });
});

lightsOutRoutes.get('/admin/swag-items', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  let items = (await db.prepare('SELECT * FROM lights_out_swag_items ORDER BY sort_order, name').all<any>()).results || [];
  if (items.length === 0) {
    let i = 0;
    for (const [name, qty] of SWAG_SEED) {
      await db.prepare(`INSERT INTO lights_out_swag_items (id, name, qty_per_player, sort_order, updated_at) VALUES (?, ?, ?, ?, datetime('now'))`)
        .bind(crypto.randomUUID().replace(/-/g, ''), name, qty, i++).run();
    }
    items = (await db.prepare('SELECT * FROM lights_out_swag_items ORDER BY sort_order, name').all<any>()).results || [];
  }
  return c.json({ success: true, data: items });
});

lightsOutRoutes.post('/admin/swag-items', authMiddleware, requireRole('admin', 'director'),
  zValidator('json', z.object({ name: z.string().min(2).max(120), qtyPerPlayer: z.number().int().min(1).max(10).default(1) })), async (c) => {
    const { name, qtyPerPlayer } = c.req.valid('json');
    const db = c.env.DB;
    const max = await db.prepare('SELECT COALESCE(MAX(sort_order), -1) as m FROM lights_out_swag_items').first<any>();
    const id = crypto.randomUUID().replace(/-/g, '');
    await db.prepare(`INSERT INTO lights_out_swag_items (id, name, qty_per_player, sort_order, updated_at) VALUES (?, ?, ?, ?, datetime('now'))`)
      .bind(id, name.trim(), qtyPerPlayer, (max?.m ?? -1) + 1).run();
    return c.json({ success: true, data: { id } });
  });

lightsOutRoutes.patch('/admin/swag-items/:id', authMiddleware, requireRole('admin', 'director'),
  zValidator('json', z.object({
    status: z.enum(['not_ordered', 'ordered', 'sample', 'shipped']).optional(),
    tracking: z.string().max(500).optional(),
    notes: z.string().max(1000).optional(),
    name: z.string().min(2).max(120).optional(),
    qtyPerPlayer: z.number().int().min(1).max(10).optional(),
    orderQty: z.number().int().min(0).max(100000).optional(),
    unitCostCents: z.number().int().min(0).max(100000000).nullable().optional(),
  })), async (c) => {
    const b = c.req.valid('json');
    const db = c.env.DB;
    const sets: string[] = []; const vals: any[] = [];
    if (b.status !== undefined) { sets.push('status = ?'); vals.push(b.status); }
    if (b.tracking !== undefined) { sets.push('tracking = ?'); vals.push(b.tracking.trim() || null); }
    if (b.notes !== undefined) { sets.push('notes = ?'); vals.push(b.notes.trim() || null); }
    if (b.name !== undefined) { sets.push('name = ?'); vals.push(b.name.trim()); }
    if (b.qtyPerPlayer !== undefined) { sets.push('qty_per_player = ?'); vals.push(b.qtyPerPlayer); }
    if (b.orderQty !== undefined) { sets.push('order_qty = ?'); vals.push(b.orderQty); }
    if (b.unitCostCents !== undefined) { sets.push('unit_cost_cents = ?'); vals.push(b.unitCostCents); }
    if (sets.length === 0) return c.json({ success: false, error: 'Nothing to update' }, 400);
    sets.push(`updated_at = datetime('now')`);
    vals.push(c.req.param('id'));
    await db.prepare(`UPDATE lights_out_swag_items SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
    return c.json({ success: true });
  });

lightsOutRoutes.get('/admin/requests', authMiddleware, requireRole('admin', 'director'), async (c) => {
  // Explicit column list, not lr.*: the table has grown ~17 bookkeeping
  // columns (one-time email stamps, stripe session ids) the admin page never
  // reads, and they were 40% of a ~1MB payload the page fetches on every open
  const rows = await c.env.DB.prepare(`
    SELECT lr.id, lr.player_name, lr.team_name, lr.birth_year, lr.position,
      lr.parent_name, lr.email, lr.phone,
      lr.jersey_name, lr.jersey_number, lr.jersey_number_request,
      lr.jersey_size, lr.jersey_size_old, lr.tee_size,
      lr.status, lr.location, lr.age_level,
      lr.amount_paid_cents, lr.paid_at, lr.created_at,
      lr.star_event_id, lr.star_verified, lr.invite_code, lr.notes,
      lr.assigned_team, lr.club_team, lr.club_team_source,
      lr.chicago_invite_sent_at, lr.stl_invite_sent_at, lr.sizes_email_sent_at,
      e.name as star_event_name
    FROM lights_out_registrations lr
    LEFT JOIN events e ON e.id = lr.star_event_id
    ORDER BY CASE lr.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, lr.created_at DESC
  `).all<any>();
  return c.json({ success: true, data: rows.results || [] });
});

// Admin: fix a registration's details (misspelled names, wrong birth year,
// bad email, jersey fixes). Updates only the fields sent; empty string
// clears a field. Never touches status, payment, or codes, and sends no
// emails.
const detailsSchema = z.object({
  player_name: z.string().trim().min(1).optional(),
  team_name: z.string().trim().optional(),
  birth_year: z.string().trim().optional(),
  position: z.string().trim().optional(),
  parent_name: z.string().trim().optional(),
  email: z.string().trim().email().optional(),
  phone: z.string().trim().optional(),
  jersey_name: z.string().trim().optional(),
  jersey_number_request: z.string().trim().optional(),
  jersey_size: z.string().trim().optional(),
  tee_size: z.string().trim().optional(),
  assigned_team: z.string().trim().optional(),
  notes: z.string().optional(),
});
lightsOutRoutes.patch('/admin/requests/:id/details', authMiddleware, requireRole('admin', 'director'),
  zValidator('json', detailsSchema), async (c) => {
    const id = c.req.param('id');
    const b = c.req.valid('json') as Record<string, string | undefined>;
    const db = c.env.DB;
    const row = await db.prepare('SELECT id FROM lights_out_registrations WHERE id = ?').bind(id).first<any>();
    if (!row) return c.json({ success: false, error: 'Not found' }, 404);
    const fields = Object.entries(b).filter(([, v]) => v !== undefined);
    if (fields.length === 0) return c.json({ success: false, error: 'Nothing to update' }, 400);
    const sets = fields.map(([k]) => `${k} = ?`).join(', ');
    const vals = fields.map(([k, v]) => {
      if (k === 'email') return String(v).toLowerCase();
      return v === '' ? null : v;
    });
    await db.prepare(`UPDATE lights_out_registrations SET ${sets} WHERE id = ?`).bind(...vals, id).run();
    return c.json({ success: true });
  });

lightsOutRoutes.patch('/admin/requests/:id', authMiddleware, requireRole('admin', 'director'),
  zValidator('json', z.object({ status: z.enum(['approved', 'denied', 'pending', 'invite_approved', 'invite_denied', 'goalie_waitlist', 'invite_requested']) })), async (c) => {
    const id = c.req.param('id');
    const { status } = c.req.valid('json');
    const db = c.env.DB;
    try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN invite_code TEXT').run(); } catch {}
    const row = await db.prepare(`
      SELECT lr.*, e.name as star_event_name FROM lights_out_registrations lr
      LEFT JOIN events e ON e.id = lr.star_event_id WHERE lr.id = ?
    `).bind(id).first<any>();
    if (!row) return c.json({ success: false, error: 'Not found' }, 404);

    const user = (c as any).get('user');
    await db.prepare(`UPDATE lights_out_registrations SET status = ?, reviewed_at = datetime('now'), reviewed_by = ? WHERE id = ?`)
      .bind(status, user?.email || user?.id || 'admin', id).run();

    // Approving a no-star INVITE REQUEST issues a single-use code and sends
    // the congratulations email with it; the code unlocks the register form
    // Position word off the row, for waitlist emails: the goalie_waitlist
    // status has carried forwards and defensemen too since 12/15/26
    const rowPk = (String(row.position || 'G').trim().toUpperCase()[0] || 'G');
    const rowPosWord = rowPk === 'F' ? 'forward' : rowPk === 'D' ? 'defense' : 'goalie';

    if (status === 'invite_approved' && row.status !== 'invite_approved') {
      const offWaitlist = row.status === 'goalie_waitlist';
      let code = row.invite_code;
      if (!code) {
        const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
        for (let tries = 0; tries < 10 && !row.invite_code; tries++) {
          code = 'GLOW-' + Array.from({ length: 5 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
          const clash = await db.prepare('SELECT 1 as x FROM lights_out_registrations WHERE invite_code = ?').bind(code).first<any>();
          if (!clash) break;
        }
        await db.prepare('UPDATE lights_out_registrations SET invite_code = ? WHERE id = ?').bind(code, id).run();
      }
      const iloc = locOf(row.location);
      await sendEmail(c.env, row.email, offWaitlist ? `A ${rowPosWord} spot opened - ${row.player_name} is invited` : `${row.player_name} is invited - Lights Out Invitational`,
        emailShell(`
          <p style="margin:0 0 14px;font-size:19px;font-weight:bold;color:#39ff14;">${offWaitlist ? `A ${rowPosWord.toUpperCase()} SPOT OPENED.` : 'CONGRATULATIONS.'} ${String(row.player_name).toUpperCase()} IS INVITED.</p>
          <p style="margin:0 0 14px;">${offWaitlist ? `A ${rowPosWord} spot just opened up, and it goes straight to the waitlist - that means ${row.player_name}.` : 'Your invite request made the cut.'} ${row.player_name} is officially invited to the <b style="color:#7fd8ff;">Lights Out Invitational</b> - ${iloc.whenWhere}. Dark arena, glowing ice, and every player keeps the custom glow jerseys, collector stick, and glow puck.</p>
          <p style="margin:0 0 10px;">Your single-use invite code:</p>
          <p style="margin:0 0 14px;text-align:center;"><span style="display:inline-block;background:#04091a;border:1px solid rgba(57,255,20,.5);border-radius:10px;padding:12px 26px;font-size:22px;font-weight:bold;letter-spacing:4px;color:#39ff14;">${code}</span></p>
          <p style="margin:0 0 16px;text-align:center;">
            <a href="${iloc.page}?invite=${encodeURIComponent(code)}" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">REGISTER WITH THIS CODE</a>
          </p>
          <p style="margin:0 0 14px;">That button opens the registration form with your code already entered - just add ${row.player_name}'s details and pay. $550 per player, or a $200 non-refundable deposit holds the spot. (Entering it by hand? Tap Register Now on the Lights Out page and choose "I have an invite code.")</p>
          <p style="margin:0;color:#ffb84d;font-size:13px;font-weight:bold;">This is an extremely limited event - the code does not hold a spot until payment is made.</p>
        `, logoFor(iloc)));
      await sendEmail(c.env, 'johnny@ultimatetournaments.com', `Lights Out invite code issued: ${row.player_name} (${code})`,
        emailShell(`<p style="margin:0;">Code <b style="color:#39ff14;">${code}</b> sent to ${row.parent_name} (${row.email}) for ${row.player_name} - ${row.team_name}.</p>`, logoFor(iloc)));
    }

    if (status === 'approved' && row.status !== 'approved') {
      const m = approvedEmail(row, id);
      await sendEmail(c.env, row.email, m.subject, m.html);
    }

    // Approve-for-waitlist (Chad, 12/19/26): the position is at cap, so
    // instead of over-capping with a code, staff parks the nomination on
    // the position waitlist. Family gets the same email the public cap
    // gate sends. Only fires off a fresh request - restoring a denied
    // waitlist row (invite_denied -> goalie_waitlist) stays silent.
    if (status === 'goalie_waitlist' && row.status === 'invite_requested' && row.email) {
      const wloc = locOf(row.location);
      const posName = rowPk === 'F' ? 'Forward' : rowPk === 'D' ? 'Defense' : 'Goalie';
      const first = String(row.player_name || '').trim().split(' ')[0] || 'your player';
      await sendEmail(c.env, row.email, `${row.player_name} is on the Lights Out ${rowPosWord} waitlist`,
        emailShell(`
          <h2 style="margin:0 0 14px;color:#39ff14;font-size:19px;">You are on the ${rowPosWord} waitlist</h2>
          <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
          <p style="margin:0 0 14px;">We reviewed your invite request, and here is where it stands: ${posName.toLowerCase()} spots for ${first}'s age group are completely full - that is how fast this event is moving. The good news: <b style="color:#7fd8ff;">${row.player_name}</b> is officially on the ${rowPosWord} waitlist for the Lights Out Invitational, ${wloc.whenWhere}.</p>
          <p style="margin:0 0 14px;">No payment is due and there is nothing else you need to do. The moment a ${rowPosWord} spot opens, we email you a single-use invite code - codes go out in waitlist order, and the spot is claimed when payment is made.</p>
          <p style="margin:0;">${rowPk === 'G' ? `Keep ${first} in the crease. We hope to see those pads under the glow.` : `Keep ${first} skating. We hope to see them under the glow.`}</p>
        `, logoFor(wloc)));
    }
    return c.json({ success: true });
  });

// The acceptance email a family gets when staff clicks Approve - shared by
// the real approval and the admin test-send below.
function approvedEmail(row: any, id: string): { subject: string; html: string } {
  const isChicago = locOf(row.location).key === 'chicago';
  return {
    subject: `${row.player_name} is IN - Lights Out Invitational`,
    html: emailShell(`
      <p style="margin:0 0 14px;font-size:19px;font-weight:bold;color:#39ff14;">CONFIRMED. ${String(row.player_name).toUpperCase()} IS IN.</p>
      <p style="margin:0 0 14px;">The star checks out. ${row.player_name} earned a Three Stars selection at ${row.star_event_name || 'a UHT event'}, and that means one thing: an official invite to the <b style="color:#7fd8ff;">glow-in-the-dark hockey tournament</b> in ${isChicago ? 'Chicago' : 'St. Louis'}.</p>
      ${isChicago
        ? `<p style="margin:0 0 14px;">Mark the calendar: <b style="color:#39ff14;">June 4-6, 2027 in Rosemont (Chicago), IL</b>. The rink announcement is coming shortly, along with ${row.player_name}'s team placement (built by age and position). The custom glow jerseys, glow puck, glow tee, and UHT hockey bag are all included - ${row.player_name} will pick it all up at check-in.</p>`
        : `<p style="margin:0 0 14px;">Mark the calendar: <b style="color:#39ff14;">June 11-13, 2027</b> in St. Louis. We will send rink details and ${row.player_name}'s team placement (built by age and position) as the event gets closer. The custom glow jerseys, glow puck, glow tape, glow tee, and UHT hockey bag are all included - ${row.player_name} will pick it all up at check-in, right before our opening ceremonies on June 11th.</p>`}
      <div style="text-align:center;margin:0 0 16px;">
        <a href="https://ultimatetournaments.com/lights-out/size?id=${id}" style="display:inline-block;background:linear-gradient(90deg,#39ff14,#00ccff);color:#04091a;text-decoration:none;font-weight:bold;padding:12px 30px;border-radius:999px;font-size:14px;">PICK ${String(row.player_name).split(' ')[0].toUpperCase()}'S JERSEY + TEE SIZES</a>
      </div>
      ${(row.amount_paid_cents || 0) < 55000 ? `
      <p style="margin:0 0 10px;color:#ffb84d;"><b>Balance due: $${((55000 - (row.amount_paid_cents || 0)) / 100).toFixed(0)}.</b> Your $200 deposit got the spot - pay the balance as soon as possible to be fully locked in for June.</p>
      <div style="text-align:center;margin:0 0 16px;">
        <a href="https://uht.chad-157.workers.dev/api/lights-out/balance/${id}" style="display:inline-block;background:transparent;border:2px solid #ffb84d;color:#ffb84d;text-decoration:none;font-weight:bold;padding:10px 28px;border-radius:999px;font-size:14px;">PAY THE BALANCE</a>
      </div>` : ''}
      <p style="margin:0 0 10px;">We made this for ${row.player_name} - press and hold (or right click) to save it, then post it anywhere. Tag <b style="color:#39ff14;">@ultimatetournaments</b> when you do - we share our favorites.</p>
      <a href="https://uht.chad-157.workers.dev/api/lights-out/share/${id}.png" style="display:block;margin:0 0 14px;">
        <img src="https://uht.chad-157.workers.dev/api/lights-out/share/${id}.png" width="100%" style="max-width:512px;border-radius:14px;display:block;margin:0 auto;" alt="${row.player_name} is officially invited to the Lights Out Invitational" />
      </a>
      <p style="margin:0;color:#7fd8ff;">Tell no one. Or tell everyone. Either way - the lights go out soon.</p>
    `, logoFor(locOf(row.location))),
  };
}

// ==========================================
// Jersey size: parents pick the size for their player's glow jerseys via
// the link in the acceptance email. Stored on the registration row so the
// admin panel can total sizes for the swag order.
// ==========================================
// Real manufacturer jersey sizes (supplier chart, Nov 2026). The number is
// the actual garment size in inches. Player cut and goalie cut are
// different garments with their own size runs; goalie cut stores as GC-*.
const PLAYER_JERSEY_SIZES = ['CHILD-36', 'YXS-38', 'YS-40', 'YM-42', 'YL-44', 'YXL-46', 'AS-48', 'AM-50', 'AL-52', 'AXL-54', 'A2XL-56', 'A3XL-58', 'A4XL-60'];
const GOALIE_JERSEY_SIZES = ['GC-44', 'GC-46', 'GC-48', 'GC-50', 'GC-52', 'GC-54', 'GC-56', 'GC-58', 'GC-60', 'GC-62', 'GC-64'];
const isJerseySize = (v: string) => PLAYER_JERSEY_SIZES.includes(v) || GOALIE_JERSEY_SIZES.includes(v);
const TEE_SIZES = ['Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult S', 'Adult M', 'Adult L', 'Adult XL', 'Adult XXL'];
const FULL_PRICE_CENTS = 55000;

lightsOutRoutes.get('/size/:id', async (c) => {
  const id = String(c.req.param('id') || '');
  const row = await c.env.DB.prepare(
    `SELECT player_name, jersey_size, tee_size, jersey_number, jersey_number_request, jersey_name, status, paid_at, amount_paid_cents, location FROM lights_out_registrations WHERE id = ?`
  ).bind(id).first<any>();
  if (!row || ['invite_requested', 'invite_denied', 'denied'].includes(String(row.status))) {
    return c.json({ success: false, error: 'Registration not found' }, 404);
  }
  const balanceCents = row.paid_at ? Math.max(0, FULL_PRICE_CENTS - (row.amount_paid_cents || 0)) : 0;
  // Sensible defaults: the number they wore when they earned the star, and
  // the player's last name - parents can change both before saving
  const nameParts = String(row.player_name || '').trim().split(/\s+/);
  return c.json({ success: true, data: {
    player_name: row.player_name,
    jersey_size: row.jersey_size || null,
    tee_size: row.tee_size || null,
    jersey_number: (() => { const n = String(row.jersey_number_request || row.jersey_number || '').trim(); return /^\d{1,2}$/.test(n) ? n : ''; })(),
    jersey_name: row.jersey_name || (nameParts.length > 1 ? nameParts[nameParts.length - 1] : '') ,
    city: locOf(row.location).key,
    jersey_sizes: PLAYER_JERSEY_SIZES,
    goalie_jersey_sizes: GOALIE_JERSEY_SIZES,
    tee_sizes: TEE_SIZES,
    balance_cents: balanceCents,
  } });
});

lightsOutRoutes.post('/size/:id', zValidator('json', z.object({
  jerseySize: z.string().optional(),
  teeSize: z.string().optional(),
  jerseyNumber: z.string().max(3).optional(),
  jerseyName: z.string().max(20).optional(),
})), async (c) => {
  const id = String(c.req.param('id') || '');
  const { jerseySize, teeSize, jerseyNumber, jerseyName } = c.req.valid('json');
  if (!jerseySize && !teeSize && jerseyNumber === undefined && jerseyName === undefined) {
    return c.json({ success: false, error: 'Nothing to save.' }, 400);
  }
  if (jerseySize && !isJerseySize(jerseySize)) return c.json({ success: false, error: 'Pick a jersey size from the list.' }, 400);
  if (teeSize && !TEE_SIZES.includes(teeSize)) return c.json({ success: false, error: 'Pick a tee size from the list.' }, 400);
  const num = (jerseyNumber || '').trim();
  if (num && !/^\d{1,2}$/.test(num)) return c.json({ success: false, error: 'Jersey number should be 1 or 2 digits.' }, 400);
  const jname = (jerseyName || '').trim().toUpperCase();
  if (jname && !/^[A-Z][A-Z .'-]{0,19}$/.test(jname)) return c.json({ success: false, error: 'Jersey name can only use letters.' }, 400);
  const r = await c.env.DB.prepare(
    `UPDATE lights_out_registrations SET
       jersey_size = COALESCE(?, jersey_size),
       tee_size = COALESCE(?, tee_size),
       jersey_number_request = COALESCE(?, jersey_number_request),
       jersey_name = COALESCE(?, jersey_name)
     WHERE id = ? AND status NOT IN ('invite_requested', 'invite_denied', 'denied')`
  ).bind(jerseySize || null, teeSize || null, num || null, jname || null, id).run();
  if (!r.meta?.changes) return c.json({ success: false, error: 'Registration not found' }, 404);
  return c.json({ success: true });
});

// ==========================================
// Balance payment: deposit families pay the remaining $350 through a fresh
// Stripe checkout. GET creates the session and redirects straight to Stripe
// so the acceptance email can link it directly.
// ==========================================
lightsOutRoutes.get('/balance/:id', async (c) => {
  const id = String(c.req.param('id') || '');
  const row = await c.env.DB.prepare(
    `SELECT id, player_name, email, status, paid_at, amount_paid_cents FROM lights_out_registrations WHERE id = ?`
  ).bind(id).first<any>();
  if (!row || !row.paid_at || ['invite_requested', 'invite_denied', 'denied'].includes(String(row.status))) {
    return c.text('Registration not found', 404);
  }
  const balance = Math.max(0, FULL_PRICE_CENTS - (row.amount_paid_cents || 0));
  if (balance <= 0) {
    return c.redirect(`https://ultimatetournaments.com/lights-out/size?id=${id}&balance=none`, 302);
  }
  const stripeResponse = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${c.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      'mode': 'payment',
      'success_url': `https://uht.chad-157.workers.dev/api/lights-out/balance-confirm?reg=${id}&session_id={CHECKOUT_SESSION_ID}`,
      'cancel_url': `https://ultimatetournaments.com/lights-out/size?id=${id}`,
      'customer_email': String(row.email || '').toLowerCase(),
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': String(balance),
      'line_items[0][price_data][product_data][name]': 'Lights Out Invitational - Remaining Balance',
      'line_items[0][price_data][product_data][description]': `${row.player_name} - pays the registration in full`,
      'line_items[0][quantity]': '1',
      'metadata[lights_out_reg_id]': id,
      'metadata[lights_out_balance]': '1',
      'payment_intent_data[metadata][lights_out_reg_id]': id,
      'payment_intent_data[description]': `Lights Out BALANCE - ${row.player_name}`,
      'payment_intent_data[metadata][player_name]': String(row.player_name || ''),
    }).toString(),
  });
  const session = await stripeResponse.json() as any;
  if (!stripeResponse.ok || !session?.url) return c.text('Could not start checkout - please try again.', 500);
  await c.env.DB.prepare('UPDATE lights_out_registrations SET balance_session_id = ? WHERE id = ?').bind(session.id, id).run();
  return c.redirect(session.url, 302);
});

lightsOutRoutes.get('/balance-confirm', async (c) => {
  const id = String(c.req.query('reg') || '');
  const sessionId = String(c.req.query('session_id') || '');
  const row = await c.env.DB.prepare(
    `SELECT id, balance_session_id FROM lights_out_registrations WHERE id = ?`
  ).bind(id).first<any>();
  const sizeUrl = `https://ultimatetournaments.com/lights-out/size?id=${id}`;
  if (!row || !sessionId || sessionId !== row.balance_session_id) return c.redirect(sizeUrl, 302);
  const sres = await fetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}`, {
    headers: { 'Authorization': `Bearer ${c.env.STRIPE_SECRET_KEY}` },
  });
  const session = await sres.json() as any;
  if (sres.ok && session?.payment_status === 'paid') {
    // Guard against double-credit on refresh: clear the session id in the same statement
    await c.env.DB.prepare(`
      UPDATE lights_out_registrations
      SET amount_paid_cents = COALESCE(amount_paid_cents, 0) + ?, payment_plan = 'full', balance_session_id = NULL
      WHERE id = ? AND balance_session_id = ?
    `).bind(session.amount_total || 0, id, sessionId).run();
    return c.redirect(sizeUrl + '&balance=paid', 302);
  }
  return c.redirect(sizeUrl, 302);
});

// ==========================================
// Swag sizes email: asks the family for jersey/tee sizes + number and name
// for the back, with their personal size link, the player's social graphic,
// and the balance button for deposit payers. Sent from the admin panel -
// test to yourself first, then one click for every paid family.
// ==========================================
function sizesEmail(row: any, id: string): { subject: string; html: string } {
  const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
  const paidCents = row.amount_paid_cents || 0;
  const balance = Math.max(0, FULL_PRICE_CENTS - paidCents);
  return {
    subject: `${first}'s glow gear needs a size - Lights Out Invitational`,
    html: emailShell(`
      <p style="margin:0 0 6px;font-size:19px;font-weight:bold;color:#39ff14;">CONFIRMED. ${String(row.player_name).toUpperCase()} IS OFFICIALLY IN.</p>
      <p style="margin:0 0 14px;">${first} is locked in for the <b style="color:#7fd8ff;">Lights Out Invitational</b> - ${locOf(row.location).whenWhere}. A glow-in-the-dark hockey tournament, and ${first} is part of it.</p>
      <p style="margin:0 0 14px;">Now that ${first} is in, we need sizes so we can start working on ${first}'s <b style="color:#7fd8ff;">custom glow jersey</b>. It takes about 30 seconds.</p>
      <p style="margin:0 0 16px;">While you are there, tell us the <b style="color:#7fd8ff;">number and last name</b> you want on the back of ${first}'s jerseys. Number requests are first come, first served within each team, so the sooner the better.</p>
      <div style="text-align:center;margin:0 0 18px;">
        <a href="https://ultimatetournaments.com/lights-out/size?id=${id}" style="display:inline-block;background:linear-gradient(90deg,#39ff14,#00ccff);color:#04091a;text-decoration:none;font-weight:bold;padding:13px 34px;border-radius:999px;font-size:15px;">PICK ${first.toUpperCase()}'S SIZES</a>
      </div>
      <p style="margin:0 0 18px;color:#7fd8ff;font-size:13px;text-align:center;">Everything will be waiting at check-in${locOf(row.location).key === 'chicago' ? '.' : ', right before our opening ceremonies on June 11th.'}</p>
      ${balance > 0 ? `
      <div style="border-top:1px solid rgba(0,204,255,.25);padding-top:16px;margin:0 0 18px;">
        <p style="margin:0 0 10px;color:#ffb84d;"><b>Balance due: $${(balance / 100).toFixed(0)}.</b> Your deposit got ${first}'s spot - pay the balance as soon as possible to be fully locked in for June.</p>
        <div style="text-align:center;">
          <a href="https://uht.chad-157.workers.dev/api/lights-out/balance/${id}" style="display:inline-block;background:transparent;border:2px solid #ffb84d;color:#ffb84d;text-decoration:none;font-weight:bold;padding:10px 28px;border-radius:999px;font-size:14px;">PAY THE BALANCE</a>
        </div>
      </div>` : ''}
      <p style="margin:0 0 10px;">And in case you missed it - this is ${first}'s official graphic. Press and hold (or right click) to save it, then post it anywhere and tag <b style="color:#39ff14;">@ultimatetournaments</b>. We share our favorites.</p>
      <a href="https://uht.chad-157.workers.dev/api/lights-out/share/${id}.png" style="display:block;margin:0 0 4px;">
        <img src="https://uht.chad-157.workers.dev/api/lights-out/share/${id}.png" width="100%" style="max-width:512px;border-radius:14px;display:block;margin:0 auto;" alt="${row.player_name} is officially registered for the Lights Out Invitational" />
      </a>
    `, logoFor(locOf(row.location))),
  };
}

// Admin: test copy of the sizes email to any address, using the most recent
// paid registration so every link (size page, graphic, balance) is real
lightsOutRoutes.post('/admin/test-sizes-email', authMiddleware, requireRole('admin', 'director'),
  zValidator('json', z.object({ to: z.string().email() })), async (c) => {
    const { to } = c.req.valid('json');
    const row = await c.env.DB.prepare(`
      SELECT * FROM lights_out_registrations
      WHERE status NOT LIKE 'invite_%' AND status != 'refunded' AND COALESCE(amount_paid_cents, 0) > 0
      ORDER BY CASE WHEN COALESCE(amount_paid_cents, 0) < 55000 THEN 0 ELSE 1 END, created_at DESC LIMIT 1
    `).first<any>();
    if (!row) return c.json({ success: false, error: 'No paid registrations yet' }, 404);
    const m = sizesEmail(row, row.id);
    await sendEmail(c.env, to, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true, data: { sample_player: row.player_name } });
  });

// Admin: the real blast - every paid family that has not had one yet.
// sizes_email_sent_at makes the button safe to click twice.
lightsOutRoutes.post('/admin/send-sizes-emails', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const rows = await c.env.DB.prepare(`
    SELECT * FROM lights_out_registrations
    WHERE status NOT LIKE 'invite_%' AND status != 'refunded' AND COALESCE(amount_paid_cents, 0) > 0
      AND sizes_email_sent_at IS NULL AND email LIKE '%_@_%'
    ORDER BY created_at LIMIT 200
  `).all<any>();
  let sent = 0;
  const failed: string[] = [];
  for (const row of (rows.results || []) as any[]) {
    try {
      const m = sizesEmail(row, row.id);
      // Direct send so a Resend rejection (rate limit etc.) is NOT marked
      // sent - the swallow-errors wrapper is for fire-and-forget emails only
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${(c.env as any).RESEND_API}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: FROM, to: [row.email], subject: m.subject, html: m.html }),
      });
      if (!res.ok) throw new Error(`resend ${res.status}`);
      await c.env.DB.prepare("UPDATE lights_out_registrations SET sizes_email_sent_at = datetime('now') WHERE id = ?")
        .bind(row.id).run();
      sent++;
    } catch (e) {
      failed.push(String(row.player_name || row.id));
      console.error('sizes email failed for', row.id, e);
    }
    // Stay under Resend's rate limit (2/sec)
    await new Promise(r => setTimeout(r, 600));
  }
  return c.json({ success: true, data: { sent, failed } });
});

// Admin: did Resend actually get the sizes blast? Compares the provider's
// recent-send log against our sent flags. ?fix=1 re-arms anyone missing.
lightsOutRoutes.get('/admin/sizes-email-audit', async (c) => {
  if (c.req.query('key') !== 'uht-coaches-2026') return c.json({ success: false, error: 'Nope' }, 403);
  const marked = await c.env.DB.prepare(`
    SELECT id, player_name, email, sizes_email_sent_at FROM lights_out_registrations
    WHERE status NOT LIKE 'invite_%' AND status != 'refunded' AND COALESCE(amount_paid_cents, 0) > 0 AND sizes_email_sent_at IS NOT NULL
  `).all<any>();
  // Resend list API: newest first, page through until we are past the blast window
  const got = new Set<string>();
  let cursor = '';
  for (let page = 0; page < 8; page++) {
    const r = await fetch(`https://api.resend.com/emails?limit=100${cursor ? `&after=${cursor}` : ''}`, {
      headers: { Authorization: `Bearer ${(c.env as any).RESEND_API}` },
    });
    if (!r.ok) return c.json({ success: false, error: `Resend list failed (${r.status})` }, 502);
    const j = await r.json() as any;
    const list = j?.data || [];
    for (const e of list) {
      if (String(e.subject || '').includes('glow gear needs a size')) {
        for (const t of (Array.isArray(e.to) ? e.to : [e.to])) got.add(String(t).toLowerCase());
      }
    }
    if (!list.length || !j?.has_more) break;
    cursor = list[list.length - 1]?.id || '';
    if (!cursor) break;
  }
  const missing = (marked.results || []).filter((m: any) => !got.has(String(m.email).toLowerCase()));
  if (c.req.query('fix') === '1' && missing.length) {
    for (const m of missing as any[]) {
      await c.env.DB.prepare('UPDATE lights_out_registrations SET sizes_email_sent_at = NULL WHERE id = ?').bind(m.id).run();
    }
  }
  return c.json({ success: true, data: {
    marked_sent: (marked.results || []).length,
    confirmed_at_resend: got.size,
    missing: missing.map((m: any) => ({ player: m.player_name, email: m.email })),
    fixed: c.req.query('fix') === '1' ? missing.length : 0,
  } });
});

// Old generic size -> closest real manufacturer size, suggested in the
// re-pick email so families have a starting point
const RESIZE_MAP: Record<string, string> = {
  'Youth S': 'YS-40', 'Youth M': 'YM-42', 'Youth L': 'YL-44', 'Youth XL': 'YXL-46',
  'Adult S': 'AS-48', 'Adult M': 'AM-50', 'Adult L': 'AL-52', 'Adult XL': 'AXL-54', 'Adult XXL': 'A2XL-56',
  'Goalie Cut Youth S': 'GC-44', 'Goalie Cut Youth M': 'GC-46', 'Goalie Cut Youth L': 'GC-48', 'Goalie Cut Youth XL': 'GC-50',
  'Goalie Cut Adult S': 'GC-52', 'Goalie Cut Adult M': 'GC-54', 'Goalie Cut Adult L': 'GC-56', 'Goalie Cut Adult XL': 'GC-58', 'Goalie Cut Adult XXL': 'GC-60',
};

// Admin: jersey re-pick blast after the switch to real manufacturer sizes
// (Nov 2026). Targets paid rows whose old pick was snapshotted into
// jersey_size_old and whose jersey_size is now empty. ?dry=1 counts,
// ?test=you@x sends a sample, otherwise sends a batch and stamps
// resize_email_sent_at. Call until remaining is 0.
lightsOutRoutes.post('/admin/resize-emails', async (c) => {
  if (c.req.query('key') !== 'uht-coaches-2026') return c.json({ success: false, error: 'Nope' }, 403);
  const db = c.env.DB;

  const resizeEmail = (row: any) => {
    const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
    const oldPick = String(row.jersey_size_old || '');
    const suggested = RESIZE_MAP[oldPick] || '';
    const wasGoalie = oldPick.startsWith('Goalie Cut ');
    return {
      subject: `Quick re-pick needed - ${row.player_name}'s Lights Out jersey size`,
      html: emailShell(`
        <p style="margin:0 0 14px;font-size:19px;font-weight:bold;color:#7fd8ff;">ONE QUICK FIX ON ${String(first).toUpperCase()}'S JERSEY</p>
        <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
        <p style="margin:0 0 14px;">We heard you - the jersey sizing was confusing, and we want ${first}'s glow jersey to fit perfectly. We have switched the size form to the manufacturer's REAL jersey sizes, with actual chest, sleeve, and body measurements for every size${wasGoalie ? ', including the goalie cut sizes' : ''}.</p>
        <p style="margin:0 0 14px;">You picked <b style="color:#dbe8f5;">${oldPick}</b> before.${suggested ? ` The closest real size is <b style="color:#39ff14;">${suggested}</b> - but please check the measurements on the form before you confirm, that is the whole point.` : ''} Your tee size and jersey name/number are saved and unchanged - this is only the jersey size.</p>
        <p style="margin:0 0 16px;text-align:center;">
          <a href="https://ultimatetournaments.com/lights-out/size?id=${encodeURIComponent(row.id)}" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">RE-PICK ${String(first).toUpperCase()}'S JERSEY SIZE</a>
        </p>
        <p style="margin:0 0 14px;">Takes about 30 seconds - the size chart with measurements is right on the page. When in doubt, size up.</p>
        <p style="margin:0;color:#ffb84d;font-size:13px;font-weight:bold;">Sorry for the double ask. We would rather bug you once more than hand ${first} a jersey that does not fit in June.</p>
      `, logoFor(locOf(row.location))),
    };
  };

  const pending = () => db.prepare(`
    SELECT id, player_name, parent_name, email, jersey_size_old FROM lights_out_registrations
    WHERE COALESCE(amount_paid_cents, 0) > 0 AND status NOT LIKE 'invite_%' AND status != 'refunded'
      AND jersey_size_old IS NOT NULL AND jersey_size_old != ''
      AND (jersey_size IS NULL OR jersey_size = '')
      AND email IS NOT NULL AND email != ''
      AND resize_email_sent_at IS NULL
    ORDER BY created_at, id
  `).all<any>();

  const test = String(c.req.query('test') || '').trim();
  if (test) {
    const rows = (await pending()).results || [];
    if (!rows.length) return c.json({ success: false, error: 'No unsent rows to sample' }, 404);
    const m = resizeEmail(rows[0]);
    await sendEmail(c.env, test, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true, data: { test, sampled: rows[0].player_name, remaining: rows.length } });
  }
  if (c.req.query('dry')) {
    const rows = (await pending()).results || [];
    return c.json({ success: true, data: { remaining: rows.length } });
  }

  const batch = Math.min(parseInt(c.req.query('batch') || '20', 10) || 20, 40);
  const rows = ((await pending()).results || []).slice(0, batch);
  const sent: string[] = [];
  for (const row of rows) {
    const m = resizeEmail(row);
    await sendEmail(c.env, row.email, m.subject, m.html);
    await db.prepare(`UPDATE lights_out_registrations SET resize_email_sent_at = datetime('now') WHERE id = ?`).bind(row.id).run();
    sent.push(row.player_name);
    await new Promise(res => setTimeout(res, 650));
  }
  const left = ((await pending()).results || []).length;
  if (sent.length > 0 && left === 0) {
    await sendEmail(c.env, 'johnny@ultimatetournaments.com', 'Lights Out: jersey re-pick email sent to every affected family',
      emailShell(`<p style="margin:0;">Every family that picked a jersey size under the old generic sizing was asked to re-pick on the new manufacturer chart. The admin swag table counts them as missing a size until they do.</p>`));
  }
  return c.json({ success: true, data: { sent: sent.length, remaining: left } });
});

// Admin: refund a registration. Refunds EVERYTHING the family paid on
// this row through Stripe (the registration payment, plus the balance
// payment when one exists) and moves the row to 'refunded'. That status
// frees the goalie-cap spot, drops the row from money totals, swag
// counts, team building, and the sizes blast - all of which only count
// non-refunded paid rows. Stripe emails the family its own refund
// receipt; we send nothing to them.
lightsOutRoutes.post('/admin/requests/:id/refund', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const id = c.req.param('id');
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN refunded_at TEXT').run(); } catch {}
  const row = await db.prepare('SELECT * FROM lights_out_registrations WHERE id = ?').bind(id).first<any>();
  if (!row) return c.json({ success: false, error: 'Not found' }, 404);
  if (row.status === 'refunded') return c.json({ success: false, error: 'Already refunded' }, 400);
  if ((row.amount_paid_cents || 0) <= 0) return c.json({ success: false, error: 'Nothing has been paid on this registration' }, 400);

  const sk = { Authorization: `Bearer ${c.env.STRIPE_SECRET_KEY}` };
  const piFor = async (sessId: string | null): Promise<string | null> => {
    if (!sessId) return null;
    const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${sessId}`, { headers: sk });
    const j = await r.json() as any;
    return r.ok && j.payment_status === 'paid' ? (j.payment_intent || null) : null;
  };

  const refunds: string[] = [];
  let refundedCents = 0;
  for (const sess of [row.stripe_session_id, row.balance_session_id]) {
    const pi = await piFor(sess);
    if (!pi) continue;
    const rr = await fetch('https://api.stripe.com/v1/refunds', {
      method: 'POST',
      headers: { ...sk, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ payment_intent: pi, 'metadata[lights_out_reg_id]': id }).toString(),
    });
    const rj = await rr.json() as any;
    if (rr.ok) {
      refunds.push(rj.id);
      refundedCents += rj.amount || 0;
    } else if (rj?.error?.code === 'charge_already_refunded') {
      refunds.push(`${pi} already refunded in Stripe`);
    } else {
      return c.json({ success: false, error: `Stripe refund failed: ${rj?.error?.message || `HTTP ${rr.status}`}` }, 502);
    }
  }
  if (refunds.length === 0) return c.json({ success: false, error: 'No paid Stripe payment found behind this registration' }, 400);

  const user = (c as any).get('user');
  await db.prepare(`
    UPDATE lights_out_registrations
    SET status = 'refunded', refunded_at = datetime('now'), reviewed_at = datetime('now'), reviewed_by = ?,
        notes = COALESCE(notes, '') || ' | Refunded $' || printf('%.2f', ? / 100.0) || ' on ' || date('now') || ' (' || ? || ')'
    WHERE id = ?
  `).bind(user?.email || user?.id || 'admin', refundedCents, refunds.join(', '), id).run();

  await sendEmail(c.env, 'johnny@ultimatetournaments.com', `Lights Out REFUND: ${row.player_name} ($${(refundedCents / 100).toFixed(2)})`,
    emailShell(`<p style="margin:0;">Refunded $${(refundedCents / 100).toFixed(2)} to ${row.parent_name} (${row.email}) for ${row.player_name} - ${row.team_name}. Stripe: ${refunds.join(', ')}. The family gets Stripe's own refund receipt; nothing else was emailed to them.</p>`));

  return c.json({ success: true, data: { refunded_cents: refundedCents, refunds } });
});

// Admin: Stripe lookup for "I paid but you show incomplete" disputes.
// /admin/stripe-lookup?key=uht-coaches-2026&email=x@y.com - every charge
// under that billing email; or &pi=pi_... for one payment intent. Each hit
// includes its Checkout session id, so staff can re-point a registration
// row at the real paid session and run /register/:id/verify on it.
lightsOutRoutes.get('/admin/stripe-lookup', async (c) => {
  if (c.req.query('key') !== 'uht-coaches-2026') return c.json({ success: false, error: 'Nope' }, 403);
  const sk = { headers: { Authorization: `Bearer ${c.env.STRIPE_SECRET_KEY}` } };
  const sessionFor = async (pi: string) => {
    if (!pi) return null;
    const sres = await fetch(`https://api.stripe.com/v1/checkout/sessions?payment_intent=${encodeURIComponent(pi)}&limit=1`, sk);
    const sj = await sres.json() as any;
    const sess = sj?.data?.[0];
    return sess ? { id: sess.id, payment_status: sess.payment_status, metadata: sess.metadata || {} } : null;
  };
  const shape = async (ch: any) => ({
    amount: `$${(ch.amount / 100).toFixed(2)}`,
    status: ch.status,
    refunded: ch.refunded,
    paid: ch.paid,
    when: new Date(ch.created * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
    description: ch.description || ch.calculated_statement_descriptor || '',
    metadata: ch.metadata || {},
    billing_email: ch.billing_details?.email || '',
    last4: ch.payment_method_details?.card?.last4 || '',
    payment_intent: ch.payment_intent || '',
    checkout_session: await sessionFor(ch.payment_intent),
  });

  // ?refund=re_... fetches one refund and its charge, to verify a refund
  // actually went through and where Stripe sent the receipt
  const refundId = String(c.req.query('refund') || '').trim();
  if (refundId) {
    const r = await fetch(`https://api.stripe.com/v1/refunds/${encodeURIComponent(refundId)}`, sk);
    const j = await r.json() as any;
    if (!r.ok) return c.json({ success: false, error: j?.error?.message || `Stripe ${r.status}` }, 502);
    let charge: any = null;
    if (j.charge) {
      const cr = await fetch(`https://api.stripe.com/v1/charges/${encodeURIComponent(j.charge)}`, sk);
      const cj = await cr.json() as any;
      if (cr.ok) charge = { amount: `$${(cj.amount / 100).toFixed(2)}`, refunded: cj.refunded, amount_refunded: `$${(cj.amount_refunded / 100).toFixed(2)}`, receipt_email: cj.receipt_email || cj.billing_details?.email || '', last4: cj.payment_method_details?.card?.last4 || '', description: cj.description || '' };
    }
    return c.json({ success: true, data: {
      refund: refundId, status: j.status, amount: `$${(j.amount / 100).toFixed(2)}`,
      created: new Date(j.created * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
      destination: j.destination_details?.type || '', charge,
    } });
  }

  const pi = String(c.req.query('pi') || '').trim();
  if (pi) {
    const r = await fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(pi)}`, sk);
    const j = await r.json() as any;
    if (!r.ok) return c.json({ success: false, error: j?.error?.message || `Stripe ${r.status}` }, 502);
    const cres = await fetch(`https://api.stripe.com/v1/charges?payment_intent=${encodeURIComponent(pi)}&limit=1`, sk);
    const cj = await cres.json() as any;
    const ch = cj?.data?.[0];
    return c.json({ success: true, data: {
      pi, pi_status: j.status, amount: `$${(j.amount / 100).toFixed(2)}`, pi_metadata: j.metadata || {},
      charge: ch ? await shape(ch) : null,
    } });
  }

  const email = String(c.req.query('email') || '').trim().toLowerCase();
  if (!email.includes('@')) return c.json({ success: false, error: 'Pass ?email= or ?pi=' }, 400);
  const q = encodeURIComponent(`billing_details.email:'${email}'`);
  const r = await fetch(`https://api.stripe.com/v1/charges/search?query=${q}&limit=20`, sk);
  const j = await r.json() as any;
  if (!r.ok) return c.json({ success: false, error: j?.error?.message || `Stripe ${r.status}` }, 502);
  const charges = [] as any[];
  for (const ch of (j.data || [])) charges.push(await shape(ch));
  return c.json({ success: true, data: { email, found: charges.length, charges } });
});

// Admin: one-time urgency reminder to every Code Sent family (Chad, Nov
// 2026): ~100 codes are out and only 35 spots remain, first come first
// serve. Key-authed. ?test=you@x.com sends one sample (first unsent row's
// data) without marking anything; ?dry=1 counts; otherwise sends a batch
// (default 20, 650ms apart for Resend's 2/sec limit) and stamps
// code_reminder_sent_at so re-calls never double-send. Call until
// remaining is 0.
lightsOutRoutes.post('/admin/code-reminder', async (c) => {
  if (c.req.query('key') !== 'uht-coaches-2026') return c.json({ success: false, error: 'Nope' }, 403);
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN code_reminder_sent_at TEXT').run(); } catch {}

  const reminderEmail = (row: any) => {
    const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
    return {
      subject: `Only 35 spots left - ${row.player_name}'s Lights Out code is still unused`,
      html: emailShell(`
        <p style="margin:0 0 14px;font-size:19px;font-weight:bold;color:#ffb84d;">ONLY 35 SPOTS LEFT. ALMOST 100 CODES ARE OUT.</p>
        <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
        <p style="margin:0 0 14px;"><b style="color:#7fd8ff;">${row.player_name}</b> is holding an invite code to the <b style="color:#7fd8ff;">Lights Out Invitational</b> - June 11-13, 2027 in St. Louis - but the code has not been used yet. A code does not hold a spot. Payment does.</p>
        <p style="margin:0 0 14px;">Here is exactly where things stand: almost 100 families are holding invite codes right now, and only <b style="color:#ffb84d;">35 spots remain</b> before the event is completely sold out. Spots are filled first come, first serve. Once the last 35 are claimed, registration closes and unused codes will not work.</p>
        <p style="margin:0 0 10px;">${first}'s single-use invite code:</p>
        <p style="margin:0 0 14px;text-align:center;"><span style="display:inline-block;background:#04091a;border:1px solid rgba(57,255,20,.5);border-radius:10px;padding:12px 26px;font-size:22px;font-weight:bold;letter-spacing:4px;color:#39ff14;">${row.invite_code}</span></p>
        <p style="margin:0 0 16px;text-align:center;">
          <a href="https://ultimatetournaments.com/lights-out?invite=${encodeURIComponent(row.invite_code)}" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">CLAIM ${first.toUpperCase()}'S SPOT NOW</a>
        </p>
        <p style="margin:0 0 14px;">$550 per player, or a $200 non-refundable deposit locks the spot today. The button opens the registration form with the code already entered.</p>
        <p style="margin:0;color:#ffb84d;font-size:13px;font-weight:bold;">If you want ${first} under the glow in June, now is the time - we would hate for you to miss it by a day.</p>
      `),
    };
  };

  const pending = () => db.prepare(`
    SELECT id, player_name, parent_name, email, invite_code FROM lights_out_registrations
    WHERE status = 'invite_approved' AND invite_code IS NOT NULL AND invite_code != ''
      AND email IS NOT NULL AND email != '' AND code_reminder_sent_at IS NULL
    ORDER BY reviewed_at, id
  `).all<any>();

  const test = String(c.req.query('test') || '').trim();
  if (test) {
    const rows = (await pending()).results || [];
    if (!rows.length) return c.json({ success: false, error: 'No unsent rows to sample' }, 404);
    const m = reminderEmail(rows[0]);
    await sendEmail(c.env, test, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true, data: { test, sampled: rows[0].player_name, remaining: rows.length } });
  }

  if (c.req.query('dry')) {
    const rows = (await pending()).results || [];
    return c.json({ success: true, data: { remaining: rows.length } });
  }

  const batch = Math.min(parseInt(c.req.query('batch') || '20', 10) || 20, 40);
  const rows = ((await pending()).results || []).slice(0, batch);
  const supp = await unsubscribedSet(db, rows.map((r: any) => r.email));
  const sent: string[] = [];
  let unsubscribed = 0;
  for (const row of rows) {
    if (supp.has(String(row.email || '').toLowerCase())) {
      // Marked so the pending query stops offering them - never emailed
      await db.prepare(`UPDATE lights_out_registrations SET code_reminder_sent_at = 'skipped-unsubscribed' WHERE id = ?`).bind(row.id).run();
      unsubscribed++;
      continue;
    }
    const m = reminderEmail(row);
    await sendEmail(c.env, row.email, m.subject, m.html);
    await db.prepare(`UPDATE lights_out_registrations SET code_reminder_sent_at = datetime('now') WHERE id = ?`).bind(row.id).run();
    sent.push(row.player_name);
    await new Promise(res => setTimeout(res, 650));
  }
  const left = ((await pending()).results || []).length;
  if (sent.length > 0 && left === 0) {
    await sendEmail(c.env, 'johnny@ultimatetournaments.com', 'Lights Out: code reminder sent to every Code Sent family',
      emailShell(`<p style="margin:0;">The 35-spots-left reminder went out to every family still holding an unused invite code. Each email carried that family's own code and register button.</p>`));
  }
  return c.json({ success: true, data: { sent: sent.length, remaining: left, unsubscribed } });
});

// Congratulations blast to every REGISTERED (paid) player: selected to the
// first-ever Lights Out Invitational, which sold out in 7 days. Deposit
// families get a PAY THE BALANCE button; paid-in-full families get a
// nothing-left-to-do line. Transactional (they are participants), so no
// unsubscribe check. Idempotent via congrats_email_sent_at.
lightsOutRoutes.post('/admin/congrats-emails', async (c) => {
  if (c.req.query('key') !== 'uht-coaches-2026') return c.json({ success: false, error: 'Nope' }, 403);
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN congrats_email_sent_at TEXT').run(); } catch {}

  const congratsEmail = (row: any) => {
    const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
    const paid = row.amount_paid_cents || 0;
    const balance = Math.max(0, 55000 - paid);
    return {
      subject: `${row.player_name} is IN - Lights Out SOLD OUT in 7 days`,
      html: emailShell(`
        <p style="margin:0 0 6px;font-size:13px;font-weight:bold;letter-spacing:3px;color:#39ff14;">CONGRATULATIONS</p>
        <h2 style="margin:0 0 14px;color:#7fd8ff;font-size:21px;">${first} is officially IN.</h2>
        <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
        <p style="margin:0 0 14px;">Congratulations - <b style="color:#7fd8ff;">${row.player_name}</b> has been selected to the <b style="color:#7fd8ff;">first-ever Lights Out Invitational</b>, June 11-13, 2027 in St. Louis. The arena goes dark, the ice glows, and ${first} will be on it.</p>
        <p style="margin:0 0 14px;text-align:center;"><span style="display:inline-block;background:#04091a;border:1px solid rgba(255,184,77,.6);border-radius:10px;padding:12px 26px;font-size:17px;font-weight:bold;letter-spacing:2px;color:#ffb84d;">SOLD OUT IN 7 DAYS</span></p>
        <p style="margin:0 0 14px;">That is not a typo. Every single spot in this event was claimed in <b style="color:#ffb84d;">one week</b> - and ${first} got one of them. You are part of something hockey has never seen before, and the demand proved it.</p>
        ${balance > 0 ? `
        <p style="margin:0 0 10px;color:#ffb84d;"><b>One thing left: your $${(balance / 100).toFixed(0)} balance.</b> Your deposit locked the spot - pay the remaining balance below and ${first} is fully locked in for June, nothing else owed.</p>
        <p style="margin:0 0 16px;text-align:center;">
          <a href="https://uht.chad-157.workers.dev/api/lights-out/balance/${row.id}" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">PAY THE $${(balance / 100).toFixed(0)} BALANCE</a>
        </p>` : `
        <p style="margin:0 0 14px;color:#39ff14;"><b>You are paid in full - there is nothing left to do.</b> The spot, the jerseys, the stick, the puck, the whole haul: locked in.</p>`}
        <p style="margin:0 0 14px;">What happens next: we build balanced teams by age and position, and everything - teams, schedules, jersey details and event info - comes to you by email and in the UHT app as June gets closer.</p>
        <p style="margin:0;">Welcome to the glow. This is going to be one for the scrapbook.</p>
      `),
    };
  };

  const pending = () => db.prepare(`
    SELECT id, player_name, parent_name, email, amount_paid_cents FROM lights_out_registrations
    WHERE status NOT LIKE 'invite_%' AND status NOT IN ('refunded', 'waitlist', 'goalie_waitlist')
      AND COALESCE(amount_paid_cents, 0) > 0
      AND email IS NOT NULL AND email != '' AND congrats_email_sent_at IS NULL
    ORDER BY created_at, id
  `).all<any>();

  // Test address comes from ?test= or the JSON body (body keeps personal
  // addresses out of URLs and logs)
  const body = await c.req.json().catch(() => ({} as any));
  const test = String(c.req.query('test') || body?.test || '').trim();
  if (test) {
    let rows = (await pending()).results || [];
    if (!rows.length) {
      // Blast already finished - sample a sent row so tests still work
      rows = ((await db.prepare(`
        SELECT id, player_name, parent_name, email, amount_paid_cents FROM lights_out_registrations
        WHERE status NOT LIKE 'invite_%' AND status NOT IN ('refunded', 'waitlist', 'goalie_waitlist')
          AND COALESCE(amount_paid_cents, 0) > 0 ORDER BY created_at, id
      `).all<any>()).results || []) as any[];
    }
    if (!rows.length) return c.json({ success: false, error: 'No rows to sample' }, 404);
    // Sample one deposit row if present so the balance button is visible
    const sample = rows.find((r: any) => (r.amount_paid_cents || 0) < 55000) || rows[0];
    const m = congratsEmail(sample);
    await sendEmail(c.env, test, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true, data: { test, sampled: sample.player_name, paid_cents: sample.amount_paid_cents } });
  }

  if (c.req.query('dry')) {
    const rows = (await pending()).results || [];
    const deposits = rows.filter((r: any) => (r.amount_paid_cents || 0) < 55000).length;
    return c.json({ success: true, data: { remaining: rows.length, deposits, paid_full: rows.length - deposits } });
  }

  const batch = Math.min(parseInt(c.req.query('batch') || '20', 10) || 20, 40);
  const rows = ((await pending()).results || []).slice(0, batch);
  const sent: string[] = [];
  for (const row of rows) {
    const m = congratsEmail(row);
    await sendEmail(c.env, row.email, m.subject, m.html);
    await db.prepare(`UPDATE lights_out_registrations SET congrats_email_sent_at = datetime('now') WHERE id = ?`).bind(row.id).run();
    sent.push(row.player_name);
    await new Promise(res => setTimeout(res, 650));
  }
  const left = ((await pending()).results || []).length;
  if (sent.length > 0 && left === 0) {
    await sendEmail(c.env, 'johnny@ultimatetournaments.com', 'Lights Out: congratulations email sent to every registered family',
      emailShell(`<p style="margin:0;">The sold-out-in-7-days congratulations email went to every paid registration. Deposit families got their own PAY THE BALANCE button; paid-in-full families got the nothing-left-to-do version.</p>`));
  }
  return c.json({ success: true, data: { sent: sent.length, remaining: left } });
});

// Sold-out notice to families who received an invite code but never
// registered: the event filled in 7 days, codes can no longer claim a spot,
// and the waitlist (plus the second location in the works) is the next move.
// Skips anyone whose email already has a paid registration, and skips
// unsubscribed addresses. Idempotent via soldout_email_sent_at.
lightsOutRoutes.post('/admin/soldout-emails', async (c) => {
  if (c.req.query('key') !== 'uht-coaches-2026') return c.json({ success: false, error: 'Nope' }, 403);
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN soldout_email_sent_at TEXT').run(); } catch {}

  const soldoutEmail = (row: any) => {
    const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
    return {
      subject: `Lights Out officially SOLD OUT in 7 days - ${first}'s next move`,
      html: emailShell(`
        <p style="margin:0 0 14px;text-align:center;"><span style="display:inline-block;background:#04091a;border:1px solid rgba(255,184,77,.6);border-radius:10px;padding:12px 26px;font-size:17px;font-weight:bold;letter-spacing:2px;color:#ffb84d;">OFFICIALLY SOLD OUT IN 7 DAYS</span></p>
        <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
        <p style="margin:0 0 14px;">The <b style="color:#7fd8ff;">Lights Out Invitational</b> is officially <b style="color:#ffb84d;">sold out</b> - every single spot claimed in 7 days. ${first}'s invite code was one of the limited few we sent, but with the event full, codes can no longer claim a spot.</p>
        <p style="margin:0 0 14px;"><b style="color:#7fd8ff;">Here is why this is not the end:</b> we are working on securing a <b style="color:#7fd8ff;">second location</b> for a second Lights Out event right now, and it could be announced in the next 2 weeks.</p>
        <p style="margin:0 0 14px;">Because ${first} received an invite, we wanted you to hear it from us first: join the waitlist and you get the <b style="color:#39ff14;">first opportunity to register</b> - before we announce anything to the Three Stars winners from our future events, and before the public hears a word. It is free, takes 30 seconds, and puts ${first} at the front of the line.</p>
        <p style="margin:0 0 16px;text-align:center;">
          <a href="https://ultimatetournaments.com/lights-out/?register=1" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">JOIN THE WAITLIST - FREE</a>
        </p>
        <p style="margin:0;">We would love to get ${first} under the glow. Keep an eye on your inbox - the next announcement could come fast.</p>
      `),
    };
  };

  const pending = () => db.prepare(`
    SELECT id, player_name, parent_name, email FROM lights_out_registrations r
    WHERE status = 'invite_approved'
      AND email IS NOT NULL AND email != '' AND soldout_email_sent_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM lights_out_registrations p
        WHERE LOWER(p.email) = LOWER(r.email) AND COALESCE(p.amount_paid_cents, 0) > 0 AND p.status != 'refunded'
      )
    ORDER BY reviewed_at, id
  `).all<any>();

  const body = await c.req.json().catch(() => ({} as any));
  const test = String(c.req.query('test') || body?.test || '').trim();
  if (test) {
    let rows = (await pending()).results || [];
    if (!rows.length) {
      rows = ((await db.prepare(`
        SELECT id, player_name, parent_name, email FROM lights_out_registrations
        WHERE status = 'invite_approved' AND email IS NOT NULL AND email != ''
        ORDER BY reviewed_at, id
      `).all<any>()).results || []) as any[];
    }
    if (!rows.length) return c.json({ success: false, error: 'No rows to sample' }, 404);
    const m = soldoutEmail(rows[0]);
    await sendEmail(c.env, test, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true, data: { test, sampled: rows[0].player_name } });
  }

  if (c.req.query('dry')) {
    const rows = (await pending()).results || [];
    return c.json({ success: true, data: { remaining: rows.length } });
  }

  const batch = Math.min(parseInt(c.req.query('batch') || '20', 10) || 20, 40);
  const rows = ((await pending()).results || []).slice(0, batch);
  const supp = await unsubscribedSet(db, rows.map((r: any) => r.email));
  const sent: string[] = [];
  let unsubscribed = 0;
  for (const row of rows) {
    if (supp.has(String(row.email || '').toLowerCase())) {
      await db.prepare(`UPDATE lights_out_registrations SET soldout_email_sent_at = 'skipped-unsubscribed' WHERE id = ?`).bind(row.id).run();
      unsubscribed++;
      continue;
    }
    const m = soldoutEmail(row);
    await sendEmail(c.env, row.email, m.subject, m.html);
    await db.prepare(`UPDATE lights_out_registrations SET soldout_email_sent_at = datetime('now') WHERE id = ?`).bind(row.id).run();
    sent.push(row.player_name);
    await new Promise(res => setTimeout(res, 650));
  }
  const left = ((await pending()).results || []).length;
  if (sent.length > 0 && left === 0) {
    await sendEmail(c.env, 'johnny@ultimatetournaments.com', 'Lights Out: sold-out notice sent to every unused-code family',
      emailShell(`<p style="margin:0;">The sold-out-in-7-days notice went to every family holding an unused invite code (families who registered were excluded). Each email pointed them at the waitlist and the second location in the works.</p>`));
  }
  return c.json({ success: true, data: { sent: sent.length, remaining: left, unsubscribed } });
});

// Admin: announce Chicago to the sold-out waitlist. The waitlist was
// promised the first opportunity to register when the second location
// landed - this is that email. Batched like the other senders: ?test=email
// sends one sample, ?dry=1 counts, otherwise sends up to ?batch (default 20,
// max 40) per call. Idempotent via chicago_invite_sent_at; families who
// already paid for Chicago are skipped.
// Photo gallery of the Chicago-edition swag (same shots as the landing
// page). Table layout + inline styles so Gmail/Apple Mail render it;
// fixed cell width keeps the grid at 3-up inside the 560px shell.
// Module scope: the admin blast AND the waitlist signup handler both send
// this email (new waitlist joiners get the announcement immediately).
const swagCell = (file: string, label: string) => `
    <td width="33%" style="padding:5px;vertical-align:top;text-align:center;">
      <img src="https://ultimatetournaments.com/lights-out-chicago-${file}.jpg" alt="${label}" width="150" style="width:100%;max-width:150px;border-radius:10px;border:1px solid rgba(0,204,255,.35);display:inline-block;" />
      <p style="margin:5px 0 0;color:#7fd8ff;font-size:11px;font-weight:bold;line-height:1.3;">${label}</p>
    </td>`;
const swagGallery = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;border-collapse:collapse;">
      <tr>${swagCell('jerseys', 'Two Glow Jerseys')}${swagCell('stick', 'Collector Stick')}${swagCell('puck', 'Glow Puck')}</tr>
      <tr>${swagCell('duffle', 'UHT Duffle Bag')}${swagCell('booklet', 'Card Booklet')}${swagCell('ring', 'Lights Out Ring')}</tr>
    </table>`;

const chicagoEmail = (row: any) => {
    const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
    return {
      subject: `The second Lights Out location is OFFICIAL - ${first} hears it first`,
      html: emailShell(`
        <p style="margin:0 0 14px;text-align:center;"><span style="display:inline-block;background:#04091a;border:1px solid rgba(57,255,20,.6);border-radius:10px;padding:12px 26px;font-size:17px;font-weight:bold;letter-spacing:2px;color:#39ff14;">CHICAGO, ILLINOIS</span></p>
        <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
        <p style="margin:0 0 14px;">We said the waitlist would hear it first, and here it is: the <b style="color:#7fd8ff;">second Lights Out Invitational</b> is official. <b style="color:#39ff14;">June 4-6, 2027 in Rosemont (Chicago), IL</b> - and registration for you is open right now.</p>
        <p style="margin:0 0 14px;">Because ${first} is on the waitlist, you are getting this <b style="color:#39ff14;">before anyone else hears a word</b> - a <b style="color:#39ff14;">7-day head start</b>. One week from today, this announcement goes out to every Three Stars winner who did not join the waitlist. <b style="color:#ffb84d;">More than 300 families are waiting on a spot, and Chicago has room for only 200 players.</b> Registration works the same as St. Louis: $550 per player, or a $200 non-refundable deposit holds the spot, with every piece of custom Chicago-edition swag included - glow jerseys, collector stick, glow puck, tee, trading cards, ring and the UHT duffle.</p>
        <p style="margin:0 0 8px;text-align:center;color:#39ff14;font-size:12px;font-weight:bold;letter-spacing:2px;">THE CHICAGO-EDITION SWAG - EVERY PLAYER TAKES IT ALL HOME</p>
        ${swagGallery}
        <p style="margin:0 0 16px;text-align:center;">
          <a href="https://ultimatetournaments.com/lights-out/chicago/" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">REGISTER FOR CHICAGO</a>
        </p>
        <p style="margin:0;color:#ffb84d;font-size:13px;font-weight:bold;">St. Louis sold out in 7 days, and your head start is only 7 days. A waitlist spot does not hold a Chicago spot - registration does.</p>
      `, CHICAGO_LOGO),
  };
};

lightsOutRoutes.post('/admin/chicago-waitlist-invites', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN chicago_invite_sent_at TEXT').run(); } catch {}

  const pending = () => db.prepare(`
    SELECT id, player_name, parent_name, email FROM lights_out_registrations r
    WHERE status = 'waitlist'
      AND email IS NOT NULL AND email != '' AND chicago_invite_sent_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM lights_out_registrations p
        WHERE LOWER(p.email) = LOWER(r.email) AND COALESCE(p.location,'stl') = 'chicago'
          AND COALESCE(p.amount_paid_cents, 0) > 0 AND p.status != 'refunded'
      )
    ORDER BY created_at, id
  `).all<any>();

  const body = await c.req.json().catch(() => ({} as any));
  const test = String(c.req.query('test') || body?.test || '').trim();
  if (test) {
    const rows = (await pending()).results || [];
    if (!rows.length) return c.json({ success: false, error: 'No waitlist rows to sample' }, 404);
    const m = chicagoEmail(rows[0]);
    await sendEmail(c.env, test, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true, data: { test, sampled: rows[0].player_name } });
  }

  if (c.req.query('dry') || body?.dry) {
    const rows = (await pending()).results || [];
    return c.json({ success: true, data: { remaining: rows.length } });
  }

  const batch = Math.min(parseInt(c.req.query('batch') || '20', 10) || 20, 40);
  const rows = ((await pending()).results || []).slice(0, batch);
  const supp = await unsubscribedSet(db, rows.map((r: any) => r.email));
  const sent: string[] = [];
  let unsubscribed = 0;
  for (const row of rows) {
    if (supp.has(String(row.email || '').toLowerCase())) {
      await db.prepare(`UPDATE lights_out_registrations SET chicago_invite_sent_at = 'skipped-unsubscribed' WHERE id = ?`).bind(row.id).run();
      unsubscribed++;
      continue;
    }
    const m = chicagoEmail(row);
    await sendEmail(c.env, row.email, m.subject, m.html);
    await db.prepare(`UPDATE lights_out_registrations SET chicago_invite_sent_at = datetime('now') WHERE id = ?`).bind(row.id).run();
    sent.push(row.player_name);
    await new Promise(res => setTimeout(res, 650));
  }
  const left = ((await pending()).results || []).length;
  if (sent.length > 0 && left === 0) {
    await sendEmail(c.env, 'johnny@ultimatetournaments.com', 'Lights Out: Chicago announcement sent to the full waitlist',
      emailShell(`<p style="margin:0;">Every sold-out waitlist family has now been told about Chicago (Rosemont, IL) with the register link. Watch the admin Lights Out page, Chicago tab, for registrations.</p>`));
  }
  return c.json({ success: true, data: { sent: sent.length, remaining: left, unsubscribed } });
});

// Admin: send the Chicago announcement to ONE family from their row - for
// goalie-waitlist families (the blast skips them on purpose) and resends
// after a bounce. Honors unsubscribes; stamps chicago_invite_sent_at so
// the dashboard badge flips.
// Move a player between the two Lights Out events (St. Louis <-> Chicago).
// Payment, status, sizes and stamps ride along untouched; the share graphic
// re-renders with the new city automatically (cache key carries the city).
// The standing private register links, shown on the admin dashboard with a
// copy button. Keys live server-side only.
lightsOutRoutes.get('/admin/private-links', authMiddleware, requireRole('admin', 'director'), async (c) => {
  return c.json({ success: true, data: (['stl', 'chicago'] as LocKey[]).map(k => ({
    city: k, label: LOCATIONS[k].label, url: privatePageUrl(k),
  })) });
});

lightsOutRoutes.post('/admin/requests/:id/switch-city', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const id = c.req.param('id');
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN city_switched_at TEXT').run(); } catch {}
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN city_switched_from TEXT').run(); } catch {}
  const row = await db.prepare('SELECT id, player_name, parent_name, email, location, status, paid_at FROM lights_out_registrations WHERE id = ?').bind(id).first<any>();
  if (!row) return c.json({ success: false, error: 'Not found' }, 404);
  const from = String(row.location || 'stl') === 'chicago' ? 'chicago' : 'stl';
  const to = from === 'chicago' ? 'stl' : 'chicago';
  const user = (c as any).get('user');
  await db.prepare(`
    UPDATE lights_out_registrations
    SET location = ?, city_switched_at = datetime('now'), city_switched_from = ?,
        notes = COALESCE(notes, '') || ? 
    WHERE id = ?
  `).bind(to, from,
    `\n[${new Date().toISOString().slice(0, 10)}] Moved ${from === 'stl' ? 'St. Louis -> Chicago' : 'Chicago -> St. Louis'} by ${user?.email || 'admin'}`,
    id).run();

  // The family hears it from us right away (Chad, 12/8): official move note,
  // with the updated graphic when the player is actually registered. The
  // ?v=moved-<city> on the image URL makes mail proxies fetch the new render.
  let emailed = false;
  if (row.email) {
    const toLoc = locOf(to);
    const fromName = from === 'chicago' ? 'Chicago' : 'St. Louis';
    const toName = to === 'chicago' ? 'Chicago' : 'St. Louis';
    const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
    const isIn = !!(row.paid_at || ['approved', 'pending'].includes(String(row.status)));
    const img = `https://uht.chad-157.workers.dev/api/lights-out/share/${row.id}.png?v=moved-${to}`;
    const graphicBlock = isIn ? `
      <p style="margin:0 0 10px;">Here is ${first}'s updated official graphic. Press and hold (or right click) to save it, then post it anywhere and tag <b style="color:#39ff14;">@ultimatetournaments</b> - we share our favorites.</p>
      <a href="${img}" style="display:block;margin:0 0 14px;">
        <img src="${img}" width="100%" style="max-width:512px;border-radius:14px;display:block;margin:0 auto;" alt="${row.player_name} is officially registered for the Lights Out Invitational - ${toName}" />
      </a>` : '';
    try {
      await sendEmail(c.env, row.email, `Official: ${row.player_name} is moved to Lights Out ${toName.toUpperCase()}`,
        emailShell(`
          <p style="margin:0 0 14px;font-size:19px;font-weight:bold;color:#39ff14;">IT'S OFFICIAL - ${String(row.player_name).toUpperCase()} IS MOVED TO ${toName.toUpperCase()}.</p>
          <p style="margin:0 0 14px;">As discussed, we have officially moved ${first} from Lights Out ${fromName} to <b style="color:#7fd8ff;">Lights Out ${toName} - ${toLoc.whenWhere}</b>.</p>
          <p style="margin:0 0 14px;">${isIn ? `${first}'s spot, payment, jersey details and sizes all came along - there is nothing you need to redo.` : `${first}'s place in line came along - there is nothing you need to redo.`}</p>
          ${graphicBlock}
          <p style="margin:0;">Questions? Just reply to this email. See you under the blacklights${to === 'chicago' ? ' in Chicago' : ' in St. Louis'}.</p>
        `, logoFor(toLoc)));
      emailed = true;
    } catch (e: any) { console.error('Switch-city email failed:', row.email, e?.message); }
  }
  return c.json({ success: true, data: { id, location: to, from, emailed } });
});

// One-family ST. LOUIS invite from the Global Waitlist: a spot opened, so
// this family skips the sold-out wall via the private register page.
// Stamps stl_invite_sent_at; safe to resend.
const stlInviteEmail = (row: any) => {
  const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
  return {
    subject: `A St. Louis spot opened - ${row.player_name} can register now`,
    html: emailShell(`
      <p style="margin:0 0 14px;text-align:center;"><span style="display:inline-block;background:#04091a;border:1px solid rgba(57,255,20,.6);border-radius:10px;padding:12px 26px;font-size:17px;font-weight:bold;letter-spacing:2px;color:#39ff14;">ST. LOUIS</span></p>
      <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
      <p style="margin:0 0 14px;"><b style="color:#39ff14;">A spot just opened in Lights Out St. Louis - and it goes to ${first}.</b> St. Louis sold out in 7 days, and the waitlist gets every opened spot first. This is that email.</p>
      <p style="margin:0 0 14px;"><b style="color:#7fd8ff;">June 11-13, 2027 in St. Louis.</b> Dark arena, glowing ice - $550 per player, or a $200 non-refundable deposit holds the spot. Every player keeps the custom glow jerseys, collector stick, glow puck, tee and duffle.</p>
      <p style="margin:0 0 16px;text-align:center;">
        <a href="${privatePageUrl('stl')}" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">REGISTER ${String(first).toUpperCase()} NOW</a>
      </p>
      <p style="margin:0;color:#ffb84d;font-size:13px;font-weight:bold;">This private link skips the waitlist entirely - but the spot is only held by registering. First come, first served.</p>
    `, STL_LOGO),
  };
};
// CLUB TEAM CROSS-REFERENCE (Chad, 12/8/26): the exact club team each
// registered player skates for, matched from our own Three Stars scoresheet
// records (which carry team_id) and club rosters. Used on the Teams tab to
// spread talent evenly across Lights Out teams. Staff can override by hand;
// the scan never overwrites a value that is already set.
const normName = (v: any) => String(v || '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();

lightsOutRoutes.post('/admin/requests/:id/club-team', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN club_team TEXT').run(); } catch {}
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN club_team_source TEXT').run(); } catch {}
  const body = await c.req.json<any>().catch(() => ({}));
  const val = String(body?.clubTeam || '').trim().slice(0, 120);
  await db.prepare(`UPDATE lights_out_registrations SET club_team = ?, club_team_source = ? WHERE id = ?`)
    .bind(val || null, val ? 'manual' : null, c.req.param('id')).run();
  return c.json({ success: true, data: { clubTeam: val || null } });
});

lightsOutRoutes.post('/admin/club-team-scan', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN club_team TEXT').run(); } catch {}
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN club_team_source TEXT').run(); } catch {}
  const regs = (await db.prepare(`
    SELECT id, player_name, star_event_id FROM lights_out_registrations
    WHERE (paid_at IS NOT NULL OR status IN ('approved', 'pending'))
      AND (club_team IS NULL OR club_team = '')
  `).all<any>()).results || [];
  if (!regs.length) return c.json({ success: true, data: { scanned: 0, matched: 0 } });

  const stars = (await db.prepare(`
    SELECT ts.player_name, ts.team_id, t.name as team, g.event_id, e.name as event_name
    FROM game_three_stars ts
    JOIN games g ON g.id = ts.game_id
    JOIN teams t ON t.id = ts.team_id
    LEFT JOIN events e ON e.id = g.event_id
    WHERE ts.player_name IS NOT NULL
  `).all<any>()).results || [];
  const rosters = (await db.prepare(`
    SELECT p.first_name || ' ' || p.last_name as full_name, t.name as team
    FROM players p
    JOIN team_players tp ON tp.player_id = p.id
    JOIN teams t ON t.id = tp.team_id
    WHERE COALESCE(tp.status, 'active') != 'inactive' AND COALESCE(t.is_active, 1) = 1
  `).all<any>()).results || [];

  const starsByName = new Map<string, any[]>();
  for (const st of stars) {
    const k = normName(st.player_name);
    if (!starsByName.has(k)) starsByName.set(k, []);
    starsByName.get(k)!.push(st);
  }
  const rosterByName = new Map<string, Set<string>>();
  for (const r of rosters) {
    const k = normName(r.full_name);
    if (!rosterByName.has(k)) rosterByName.set(k, new Set());
    rosterByName.get(k)!.add(r.team);
  }

  const updates: any[] = [];
  let matched = 0;
  for (const rg of regs) {
    const n = normName(rg.player_name);
    let club: string | null = null; let source: string | null = null;
    const hits = starsByName.get(n) || [];
    const own = hits.filter(h => h.event_id === rg.star_event_id);
    const pick = (list: any[]) => {
      const count = new Map<string, number>();
      for (const h of list) count.set(h.team, (count.get(h.team) || 0) + 1);
      return [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
    };
    if (own.length) { club = pick(own); source = 'scoresheet'; }
    else if (hits.length) { club = pick(hits); source = 'scoresheet-other-event'; }
    else {
      const ros = rosterByName.get(n);
      if (ros && ros.size) { club = [...ros][0]; source = ros.size > 1 ? 'roster-multiple' : 'roster'; }
    }
    if (club) {
      matched++;
      updates.push(db.prepare(`UPDATE lights_out_registrations SET club_team = ?, club_team_source = ? WHERE id = ?`).bind(club, source, rg.id));
    }
  }
  for (let i = 0; i < updates.length; i += 50) await db.batch(updates.slice(i, i + 50));
  return c.json({ success: true, data: { scanned: regs.length, matched } });
});

lightsOutRoutes.post('/admin/requests/:id/stl-invite', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN stl_invite_sent_at TEXT').run(); } catch {}
  const row = await db.prepare(
    `SELECT id, player_name, parent_name, email FROM lights_out_registrations WHERE id = ?`
  ).bind(c.req.param('id')).first<any>();
  if (!row) return c.json({ success: false, error: 'Registration not found' }, 404);
  if (!row.email) return c.json({ success: false, error: 'No email on this registration' }, 400);
  const supp = await unsubscribedSet(db, [row.email]);
  if (supp.has(String(row.email).toLowerCase())) {
    return c.json({ success: false, error: 'This family unsubscribed from emails - not sent' }, 400);
  }
  const m = stlInviteEmail(row);
  await sendEmail(c.env, row.email, m.subject, m.html);
  await db.prepare(`UPDATE lights_out_registrations SET stl_invite_sent_at = datetime('now') WHERE id = ?`).bind(row.id).run();
  return c.json({ success: true, data: { to: row.email } });
});

lightsOutRoutes.post('/admin/requests/:id/chicago-invite', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const row = await db.prepare(
    `SELECT id, player_name, parent_name, email FROM lights_out_registrations WHERE id = ?`
  ).bind(c.req.param('id')).first<any>();
  if (!row) return c.json({ success: false, error: 'Registration not found' }, 404);
  if (!row.email) return c.json({ success: false, error: 'No email on this registration' }, 400);
  const supp = await unsubscribedSet(db, [row.email]);
  if (supp.has(String(row.email).toLowerCase())) {
    return c.json({ success: false, error: 'This family unsubscribed from emails - not sent' }, 400);
  }
  const m = chicagoEmail(row);
  await sendEmail(c.env, row.email, m.subject, m.html);
  await db.prepare(`UPDATE lights_out_registrations SET chicago_invite_sent_at = datetime('now') WHERE id = ?`).bind(row.id).run();
  return c.json({ success: true, data: { to: row.email } });
});

// Head-start reminder to waitlist families who have not registered for
// Chicago: live sold counts, goalie scarcity, and the Friday 12/12
// deadline when the announcement goes to every Three Stars winner.
const chicagoReminderEmail = (row: any, stats: { paid: number; squirtGoalieLeft: number }) => {
  const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
  const goalieLine = stats.squirtGoalieLeft <= 0
    ? `Goalies are moving fastest: <b style="color:#ffb84d;">Squirt goalie spots are gone</b>, and the other divisions are filling.`
    : stats.squirtGoalieLeft === 1
    ? `Goalies are moving fastest: <b style="color:#ffb84d;">Squirt goalies are down to the last spot.</b>`
    : `Goalie spots are capped per division and going fast.`;
  return {
    subject: `4 days left: ${first}'s Chicago head start ends Friday`,
    html: emailShell(`
      <p style="margin:0 0 14px;text-align:center;"><span style="display:inline-block;background:#04091a;border:1px solid rgba(57,255,20,.6);border-radius:10px;padding:12px 26px;font-size:17px;font-weight:bold;letter-spacing:2px;color:#39ff14;">CHICAGO, ILLINOIS</span></p>
      <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
      <p style="margin:0 0 14px;">Quick update, 72 hours in: <b style="color:#39ff14;">Chicago is already nearly 50% sold or spoken for.</b> ${goalieLine}</p>
      <p style="margin:0 0 14px;">${first}'s waitlist head start <b style="color:#39ff14;">ends Friday, December 12</b>. That day, this announcement goes out to <b style="color:#7fd8ff;">every Three Stars winner from every UHT event</b>, and whatever spots are left are open to all of them. More than 300 families were already waiting when the doors opened.</p>
      <p style="margin:0 0 14px;"><b style="color:#39ff14;">June 4-6, 2027 in Rosemont (Chicago), IL.</b> $550 per player, or a $200 non-refundable deposit holds the spot - every piece of custom Chicago-edition swag included.</p>
      <p style="margin:0 0 16px;text-align:center;">
        <a href="https://ultimatetournaments.com/lights-out/chicago/" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">REGISTER FOR CHICAGO</a>
      </p>
      <p style="margin:0;color:#ffb84d;font-size:13px;font-weight:bold;">St. Louis sold out in 7 days. A waitlist spot does not hold a Chicago spot - registration does.</p>
    `, CHICAGO_LOGO),
  };
};
lightsOutRoutes.post('/admin/chicago-waitlist-reminder', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN chicago_reminder_sent_at TEXT').run(); } catch {}
  const pending = () => db.prepare(`
    SELECT id, player_name, parent_name, email FROM lights_out_registrations r
    WHERE status = 'waitlist'
      AND email IS NOT NULL AND email != '' AND chicago_reminder_sent_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM lights_out_registrations p
        WHERE LOWER(p.email) = LOWER(r.email) AND COALESCE(p.location,'stl') = 'chicago'
          AND COALESCE(p.amount_paid_cents, 0) > 0 AND p.status != 'refunded'
      )
    ORDER BY created_at, id
  `).all<any>();
  // Live stats so the scarcity claims are true at the moment of sending
  const liveStats = async () => {
    const s = await db.prepare(`
      SELECT COUNT(*) AS paid,
        SUM(CASE WHEN CAST(birth_year AS INT) BETWEEN 2016 AND 2017 AND UPPER(SUBSTR(COALESCE(position,''),1,1)) = 'G' THEN 1 ELSE 0 END) AS squirt_goalies
      FROM lights_out_registrations
      WHERE COALESCE(location,'stl') = 'chicago' AND status = 'approved' AND COALESCE(amount_paid_cents,0) > 0
    `).first<any>();
    return { paid: s?.paid || 0, squirtGoalieLeft: 8 - (s?.squirt_goalies || 0) };
  };

  const body = await c.req.json().catch(() => ({} as any));
  const test = String(c.req.query('test') || body?.test || '').trim();
  if (test) {
    const rows = (await pending()).results || [];
    if (!rows.length) return c.json({ success: false, error: 'No rows to sample' }, 404);
    const m = chicagoReminderEmail(rows[0], await liveStats());
    await sendEmail(c.env, test, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true, data: { test, sampled: rows[0].player_name } });
  }
  if (c.req.query('dry') || body?.dry) {
    return c.json({ success: true, data: { remaining: ((await pending()).results || []).length } });
  }

  const rows = ((await pending()).results || []).slice(0, 20);
  const supp = await unsubscribedSet(db, rows.map((r: any) => r.email));
  const stats = await liveStats();
  let sent = 0;
  for (const row of rows) {
    if (supp.has(String(row.email || '').toLowerCase())) {
      await db.prepare(`UPDATE lights_out_registrations SET chicago_reminder_sent_at = 'skipped-unsubscribed' WHERE id = ?`).bind(row.id).run();
      continue;
    }
    const m = chicagoReminderEmail(row, stats);
    await sendEmail(c.env, row.email, m.subject, m.html);
    await db.prepare(`UPDATE lights_out_registrations SET chicago_reminder_sent_at = datetime('now') WHERE id = ?`).bind(row.id).run();
    sent++;
    await new Promise(res => setTimeout(res, 650));
  }
  const left = ((await pending()).results || []).length;
  return c.json({ success: true, data: { sent, remaining: left } });
});

// Last-call to waitlist families who still have not registered for Chicago:
// the head start ends TODAY (Thu 12/11), the Three Stars announcement goes
// out tomorrow morning. One email per family (deduped by address - the
// earlier blasts went per player row), stamped on every row sharing the
// address so it can never double-send.
const chicagoLastCallEmail = (row: any) => {
  const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
  return {
    subject: `LAST DAY: ${first}'s Chicago head start ends tonight`,
    html: emailShell(`
      <p style="margin:0 0 14px;text-align:center;"><span style="display:inline-block;background:#04091a;border:1px solid rgba(255,184,77,.7);border-radius:10px;padding:12px 26px;font-size:17px;font-weight:bold;letter-spacing:2px;color:#ffb84d;">LAST CALL - CHICAGO</span></p>
      <p style="margin:0 0 14px;">Hi ${row.parent_name},</p>
      <p style="margin:0 0 14px;">This is it - <b style="color:#ffb84d;">today is the last day of the waitlist head start</b>. Tomorrow morning, the Chicago announcement goes out to <b style="color:#7fd8ff;">every Three Stars winner from every UHT event</b>, and the waitlist advantage is gone for good.</p>
      <p style="margin:0 0 14px;"><b style="color:#39ff14;">Chicago is already over 60% full</b> between registrations on the site and families who have told us they are in. Once tomorrow's announcement lands, whatever is left is first come, first served against every one of those families at once. St. Louis sold out in 7 days.</p>
      <p style="margin:0 0 14px;">If you told us you are in but have not registered yet, today is the day to lock it in - <b style="color:#ffb84d;">a spot is only held once registration is complete</b>.</p>
      <p style="margin:0 0 14px;"><b style="color:#39ff14;">June 4-6, 2027 in Rosemont (Chicago), IL.</b> $550 per player, or a $200 non-refundable deposit holds the spot - every piece of custom Chicago-edition swag included.</p>
      <p style="margin:0 0 16px;text-align:center;">
        <a href="https://ultimatetournaments.com/lights-out/chicago/" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">REGISTER FOR CHICAGO</a>
      </p>
      <p style="margin:0;color:#ffb84d;font-size:13px;font-weight:bold;">A waitlist spot does not hold a Chicago spot - registration does.</p>
    `, CHICAGO_LOGO),
  };
};
lightsOutRoutes.post('/admin/chicago-waitlist-lastcall', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN chicago_lastcall_sent_at TEXT').run(); } catch {}
  // One row per family: the earliest waitlist row for each distinct address
  // that got the original invite and has no paid Chicago registration.
  const pending = () => db.prepare(`
    SELECT id, player_name, parent_name, email FROM lights_out_registrations
    WHERE id IN (
      SELECT MIN(r.id) FROM lights_out_registrations r
      WHERE r.status IN ('waitlist', 'goalie_waitlist')
        AND r.email IS NOT NULL AND r.email != ''
        AND r.chicago_lastcall_sent_at IS NULL
        AND r.chicago_invite_sent_at IS NOT NULL AND r.chicago_invite_sent_at != 'skipped-unsubscribed'
        AND NOT EXISTS (
          SELECT 1 FROM lights_out_registrations p
          WHERE LOWER(p.email) = LOWER(r.email) AND COALESCE(p.location,'stl') = 'chicago'
            AND COALESCE(p.amount_paid_cents, 0) > 0 AND p.status != 'refunded'
        )
      GROUP BY LOWER(TRIM(r.email))
    )
    ORDER BY created_at, id
  `).all();

  const body = await c.req.json().catch(() => ({} as any));
  const test = String(c.req.query('test') || body?.test || '').trim();
  if (test) {
    const rows = ((await pending()) as any).results || [];
    if (!rows.length) return c.json({ success: false, error: 'No rows to sample' }, 404);
    const m = chicagoLastCallEmail(rows[0]);
    await sendEmail(c.env, test, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true, data: { test, sampled: rows[0].player_name } });
  }
  if (c.req.query('dry') || body?.dry) {
    return c.json({ success: true, data: { remaining: (((await pending()) as any).results || []).length } });
  }

  const batch = Math.min(parseInt(c.req.query('batch') || '20', 10) || 20, 40);
  const rows = (((await pending()) as any).results || []).slice(0, batch);
  const supp = await unsubscribedSet(db, rows.map((r: any) => r.email));
  let sent = 0;
  let unsubscribed = 0;
  for (const row of rows) {
    const stampAll = (val: string) => db.prepare(
      `UPDATE lights_out_registrations SET chicago_lastcall_sent_at = ? WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) AND chicago_lastcall_sent_at IS NULL`
    ).bind(val, row.email).run();
    if (supp.has(String(row.email || '').toLowerCase())) {
      await stampAll('skipped-unsubscribed');
      unsubscribed++;
      continue;
    }
    const m = chicagoLastCallEmail(row);
    await sendEmail(c.env, row.email, m.subject, m.html);
    await stampAll(new Date().toISOString().replace('T', ' ').slice(0, 19));
    sent++;
    await new Promise(res => setTimeout(res, 650));
  }
  const left = (((await pending()) as any).results || []).length;
  return c.json({ success: true, data: { sent, remaining: left, unsubscribed } });
});

// Chicago announcement to every Three Stars winner family NOT already in
// the Chicago funnel: audience = the lightsout_targets marketing table
// from the November STL announcement (coach / parent / follower variants,
// same personalization fields), minus anyone with a waitlist row (they had
// the 7-day head start series) or any Chicago registration row (they
// already know). Stamped per row in lightsout_targets.chicago_sent_at.
// Sends through the Resend batch API - 100 per call - so the ~2k list
// clears in a handful of invocations instead of one email at a time.
const chicagoAnnounceStats = async (db: any) => {
  const s = (await db.prepare(`
    SELECT COUNT(*) AS paid FROM lights_out_registrations
    WHERE COALESCE(location,'stl') = 'chicago' AND COALESCE(amount_paid_cents,0) > 0 AND status != 'refunded'
  `).first()) as any;
  // 33 families have committed by email but not registered (Chad, 12/11).
  // Floor to the nearest 5 so the percentage is always an undercount and
  // the "sold or spoken for" claim stays truthful as sales move.
  const pct = Math.floor((((s?.paid || 0) + 33) / 200) * 100 / 5) * 5;
  return { pct };
};
// team_id -> full-season Three Stars tallies, so every variant (followers
// included) can show the complete star list for each team, always current.
type StarMap = Map<string, { name: string; players: { name: string; stars: number }[] }>;
const chicagoStarMap = async (db: any): Promise<StarMap> => {
  const out: StarMap = new Map();
  const tallies = (await db.prepare(`
    SELECT g.team_id, t.name AS team_name, TRIM(g.player_name) AS player_name, COUNT(*) AS stars
    FROM game_three_stars g JOIN teams t ON t.id = g.team_id
    WHERE g.player_name IS NOT NULL AND g.player_name != ''
    GROUP BY g.team_id, LOWER(TRIM(g.player_name))
    ORDER BY t.name, stars DESC, player_name
  `).all()) as any;
  for (const r of (tallies.results || []) as any[]) {
    if (!out.has(r.team_id)) out.set(r.team_id, { name: r.team_name, players: [] });
    out.get(r.team_id)!.players.push({ name: r.player_name, stars: r.stars });
  }
  return out;
};
const chicagoAnnounceEmail = (t: any, pct: number, registered?: Set<string>, starMap?: StarMap): { subject: string; html: string } => {
  // Chicago-registered player names, matched loosely (either token order,
  // since scoresheet names arrive both First Last and LAST FIRST).
  const isReg = (name: string) => {
    if (!registered) return false;
    const n = name.toLowerCase().replace(/\s+/g, ' ').trim();
    return registered.has(n) || registered.has(n.split(' ').reverse().join(' '));
  };
  const chip = `<p style="margin:0 0 14px;text-align:center;"><span style="display:inline-block;background:#04091a;border:1px solid rgba(57,255,20,.6);border-radius:10px;padding:12px 26px;font-size:17px;font-weight:bold;letter-spacing:2px;color:#39ff14;">LIGHTS OUT - CHICAGO</span></p>`;
  const facts = `
      <p style="margin:0 0 14px;"><b style="color:#39ff14;">June 4-6, 2027 in Rosemont (Chicago), IL.</b> The arena goes dark, the ice glows, and players are placed on teams built and balanced by age and position - no team entry needed. $550 per player, or a $200 non-refundable deposit holds the spot - every piece of custom Chicago-edition swag included: glow home and away jerseys theirs to keep, a collector stick, a glow puck and more.</p>
      <p style="margin:0 0 14px;"><b style="color:#ffb84d;">St. Louis sold out in 7 days.</b> Chicago opened one week ago to the waitlist alone and is <b style="color:#39ff14;">already over ${pct}% sold or spoken for</b> between registrations on the site and families who have told us they are in.</p>`;
  const cta = `
      <p style="margin:0 0 16px;text-align:center;">
        <a href="https://ultimatetournaments.com/lights-out/chicago/" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">REGISTER FOR CHICAGO</a>
      </p>
      <p style="margin:0;color:#ffb84d;font-size:13px;font-weight:bold;">Spots are first come, first served - a spot is only held once registration is complete.</p>`;
  const dmen = `<p style="margin:0 0 14px;">One more thing: Three Stars are selected automatically from our live scoring, and defensemen do not always show up on the scoresheet the way goalies and forwards do. Any parent or coach can nominate a deserving defenseman on the site - hit <b>Request an Invite</b> on the Chicago page. It is free, and we read every single one.</p>`;
  const regBadge = ` <b style="color:#39ff14;">- already registered for Chicago!</b>`;
  const starText = (n: number) => n === 1 ? '1 star' : `${n} stars`;
  const teamIds: string[] = String(t.team_ids || '').split(/[^a-zA-Z0-9_-]+/).filter(Boolean);
  // Full star list per team, rendered live from game_three_stars; '' when
  // the map is missing or no team matched, so callers can fall back.
  const teamListItems = (): string => {
    if (!starMap) return '';
    const items: string[] = [];
    for (const id of teamIds.slice(0, 6)) {
      const tm = starMap.get(id);
      if (!tm || !tm.players.length) continue;
      const ps = tm.players.map(p => {
        const label = `${p.name} (${starText(p.stars)})`;
        return isReg(p.name) ? `${label}${regBadge}` : label;
      }).join('; ');
      items.push(`<li><b>${tm.name}</b>: ${ps}</li>`);
    }
    if (teamIds.length > 6 && items.length) items.push(`<li>...and more - every Three Stars winner on your teams is in.</li>`);
    return items.join('');
  };
  if (t.audience === 'coach') {
    const starList = teamListItems() || String(t.star_list || '').split(' || ').filter(Boolean).map((seg: string) => {
      const ci = seg.indexOf(': ');
      if (ci < 0) return `<li>${seg}</li>`;
      const players = seg.slice(ci + 2).split('; ').map((p: string) => {
        const nm = p.replace(/\s*\(.*?\)\s*$/, '').trim();
        return isReg(nm) ? `${p}${regBadge}` : p;
      }).join('; ');
      return `<li>${seg.slice(0, ci)}: ${players}</li>`;
    }).join('');
    return {
      subject: 'Your players can claim a Lights Out CHICAGO spot - nearly sold out already',
      html: emailShell(`
      ${chip}
      <p style="margin:0 0 14px;">Hi Coach,</p>
      <p style="margin:0 0 14px;">The second Lights Out Invitational is official: <b style="color:#39ff14;">CHICAGO</b>. Registration is open right now, and a Three Stars selection at any UHT event gets a player in. These players from your team earned it:</p>
      <ul style="margin:0 0 14px;padding-left:20px;">${starList}</ul>
      ${facts}
      <p style="margin:0 0 14px;"><b>Make sure those families know</b> - forward this email or share the link with them. The spots will not wait.</p>
      ${dmen}
      ${cta}
      `, CHICAGO_LOGO),
    };
  }
  if (t.audience === 'parent') {
    const sl = String(t.star_list || '');
    const firstPlayer = sl.split(';')[0]?.replace(/\(.*\)/, '').trim() || 'Your player';
    const firstName = firstPlayer.split(' ')[0];
    const teamList = teamListItems();
    const teamBlock = teamList ? `
      <p style="margin:0 0 6px;">Every Three Stars selection from the team so far:</p>
      <ul style="margin:0 0 14px;padding-left:20px;">${teamList}</ul>` : '';
    if (isReg(firstPlayer)) {
      return {
        subject: `${firstName} is locked in for Lights Out CHICAGO`,
        html: emailShell(`
      ${chip}
      <p style="margin:0 0 14px;">Hi${t.first_name ? ' ' + t.first_name : ''},</p>
      <p style="margin:0 0 14px;">The second Lights Out Invitational is official: <b style="color:#39ff14;">CHICAGO</b> - and ${firstPlayer} is <b style="color:#39ff14;">already registered</b>. The spot is locked in, and there is nothing more you need to do.</p>
      ${teamBlock}
      ${facts}
      <p style="margin:0 0 14px;"><b>Know a teammate with a Three Stars selection?</b> Forward this email - spots are first come, first served and they are going fast.</p>
      ${dmen}
      `, CHICAGO_LOGO),
      };
    }
    return {
      subject: `${firstName} can claim a Lights Out CHICAGO spot - nearly sold out already`,
      html: emailShell(`
      ${chip}
      <p style="margin:0 0 14px;">Hi${t.first_name ? ' ' + t.first_name : ''},</p>
      <p style="margin:0 0 14px;">The second Lights Out Invitational is official: <b style="color:#39ff14;">CHICAGO</b> - and <b>${sl}</b> this season, which means ${firstName} can register right now. The selection was earned on the ice, and it is the only way in.</p>
      ${teamBlock}
      ${facts}
      ${dmen}
      ${cta}
      `, CHICAGO_LOGO),
    };
  }
  const followerList = teamListItems();
  return {
    subject: 'Lights Out CHICAGO is open - Three Stars winners are in',
    html: emailShell(`
      ${chip}
      <p style="margin:0 0 14px;">Hi${t.first_name ? ' ' + t.first_name : ''},</p>
      <p style="margin:0 0 14px;">The second Lights Out Invitational is official: <b style="color:#39ff14;">CHICAGO</b>. Registration is open right now, and a Three Stars selection at any UHT event gets a player in. You follow <b>${t.team_names || 'a UHT team'}</b> in the UHT app${followerList ? ' - these players have earned their Lights Out invite so far:' : ' - if your player was announced as a star at any UHT game this season, they are in.'}</p>
      ${followerList ? `<ul style="margin:0 0 14px;padding-left:20px;">${followerList}</ul>` : ''}
      ${facts}
      ${dmen}
      ${cta}
      `, CHICAGO_LOGO),
  };
};
// Chicago-registered player names (paid, not refunded), both token orders,
// so emails can mark star players whose spot is already locked.
const chicagoRegisteredNames = async (db: any): Promise<Set<string>> => {
  const out = new Set<string>();
  const rows = (await db.prepare(`
    SELECT player_name FROM lights_out_registrations
    WHERE COALESCE(location,'stl') = 'chicago' AND status != 'refunded'
      AND COALESCE(amount_paid_cents, 0) > 0 AND player_name IS NOT NULL AND player_name != ''
  `).all()) as any;
  for (const r of (rows.results || [])) {
    const n = String(r.player_name).toLowerCase().replace(/\s+/g, ' ').trim();
    if (n) { out.add(n); out.add(n.split(' ').reverse().join(' ')); }
  }
  return out;
};
lightsOutRoutes.post('/admin/chicago-announce', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lightsout_targets ADD COLUMN chicago_sent_at TEXT').run(); } catch {}
  const pending = () => db.prepare(`
    SELECT * FROM lightsout_targets t
    WHERE t.email IS NOT NULL AND t.email != '' AND t.chicago_sent_at IS NULL
      AND LOWER(TRIM(t.email)) NOT IN (
        SELECT LOWER(TRIM(email)) FROM lights_out_registrations
        WHERE email IS NOT NULL AND email != ''
          AND (status IN ('waitlist','goalie_waitlist') OR COALESCE(location,'stl') = 'chicago')
      )
    ORDER BY CASE t.audience WHEN 'coach' THEN 0 WHEN 'parent' THEN 1 ELSE 2 END, t.id
  `).all();

  const body = await c.req.json().catch(() => ({} as any));
  const test = String(c.req.query('test') || body?.test || '').trim();
  const { pct } = await chicagoAnnounceStats(db);
  const registered = await chicagoRegisteredNames(db);
  const starMap = await chicagoStarMap(db);
  if (test) {
    let rows = (((await pending()) as any).results || []);
    if (!rows.length) {
      // Queue is clear - preview off already-sent rows instead.
      rows = ((await db.prepare(`SELECT * FROM lightsout_targets WHERE team_ids IS NOT NULL AND team_ids != '' ORDER BY id DESC LIMIT 400`).all()) as any).results || [];
    }
    if (!rows.length) return c.json({ success: false, error: 'No rows to sample' }, 404);
    const samples: string[] = [];
    for (const aud of ['coach', 'parent', 'follower']) {
      const row = rows.find((r: any) => r.audience === aud);
      if (!row) continue;
      const m = chicagoAnnounceEmail(row, pct, registered, starMap);
      await sendEmail(c.env, test, `[TEST ${aud.toUpperCase()}] ${m.subject}`, m.html);
      samples.push(`${aud}: ${row.email}`);
      await new Promise(res => setTimeout(res, 650));
    }
    return c.json({ success: true, data: { test, samples, pct } });
  }
  if (c.req.query('dry') || body?.dry) {
    const rows = (((await pending()) as any).results || []);
    const by: Record<string, number> = {};
    for (const r of rows as any[]) by[r.audience] = (by[r.audience] || 0) + 1;
    return c.json({ success: true, data: { remaining: rows.length, by, pct } });
  }

  const batch = Math.min(parseInt(c.req.query('batch') || '300', 10) || 300, 300);
  const rows = (((await pending()) as any).results || []).slice(0, batch);
  const supp = await unsubscribedSet(db, rows.map((r: any) => r.email));
  let sent = 0;
  let unsubscribed = 0;
  const live: any[] = [];
  for (const r of rows as any[]) {
    if (supp.has(String(r.email || '').trim().toLowerCase())) {
      await db.prepare(`UPDATE lightsout_targets SET chicago_sent_at = 'skipped-unsubscribed' WHERE id = ?`).bind(r.id).run();
      unsubscribed++;
    } else {
      live.push(r);
    }
  }
  for (let i = 0; i < live.length; i += 100) {
    const chunk = live.slice(i, i + 100);
    const payload = chunk.map((t: any) => {
      const m = chicagoAnnounceEmail(t, pct, registered, starMap);
      return { from: FROM, to: [t.email], reply_to: 'johnny@ultimatetournaments.com', subject: m.subject, html: m.html };
    });
    const resp = await fetch('https://api.resend.com/emails/batch', {
      method: 'POST',
      headers: { Authorization: `Bearer ${(c.env as any).RESEND_API}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      console.error('Chicago announce batch failed:', resp.status, await resp.text().catch(() => ''));
      return c.json({ success: false, error: `Resend batch failed after ${sent} sends this call`, sent }, 502);
    }
    const ids = chunk.map((t: any) => t.id);
    await db.prepare(`UPDATE lightsout_targets SET chicago_sent_at = datetime('now') WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).run();
    sent += chunk.length;
  }
  const left = (((await pending()) as any).results || []).length;
  return c.json({ success: true, data: { sent, unsubscribed, remaining: left, pct } });
});

// Admin: top up lightsout_targets with people the November build missed -
// coaches, last-name-matched parents and followers of any team with a
// Three Stars winner whose email is not yet in the table. Star lists are
// rebuilt from the full season of game_three_stars, so stars earned after
// the 11/13 build (and anyone who joined or followed since) get picked up.
// New rows have chicago_sent_at NULL, so /admin/chicago-announce sends to
// exactly these people on its next run. ?dry=1 counts without inserting.
lightsOutRoutes.post('/admin/chicago-rebuild-targets', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const starText = (n: number) => n === 1 ? '1 star' : `${n} stars`;
  const tallies = (await db.prepare(`
    SELECT g.team_id, t.name AS team_name, TRIM(g.player_name) AS player_name, COUNT(*) AS stars
    FROM game_three_stars g JOIN teams t ON t.id = g.team_id
    WHERE g.player_name IS NOT NULL AND g.player_name != ''
    GROUP BY g.team_id, LOWER(TRIM(g.player_name))
    ORDER BY t.name, stars DESC, player_name
  `).all()) as any;
  const byTeam = new Map<string, { name: string; players: { name: string; stars: number }[] }>();
  for (const r of (tallies.results || []) as any[]) {
    if (!byTeam.has(r.team_id)) byTeam.set(r.team_id, { name: r.team_name, players: [] });
    byTeam.get(r.team_id)!.players.push({ name: r.player_name, stars: r.stars });
  }
  const pool = (await db.prepare(`
    SELECT u.email, u.first_name, u.last_name, l.team_id, l.link FROM (
      SELECT user_id, team_id, 'coach' AS link FROM team_coaches
      UNION SELECT user_id, team_id, 'follow' FROM user_follows
    ) l JOIN users u ON u.id = l.user_id
    WHERE u.email IS NOT NULL AND u.email != ''
      AND l.team_id IN (SELECT DISTINCT team_id FROM game_three_stars)
      AND LOWER(TRIM(u.email)) NOT IN (SELECT LOWER(TRIM(email)) FROM lightsout_targets)
  `).all()) as any;
  const cands = new Map<string, { first: string; last: string; coachTeams: Set<string>; teams: Set<string> }>();
  for (const r of (pool.results || []) as any[]) {
    const email = String(r.email).trim().toLowerCase();
    let cd = cands.get(email);
    if (!cd) { cd = { first: r.first_name || '', last: r.last_name || '', coachTeams: new Set(), teams: new Set() }; cands.set(email, cd); }
    cd.teams.add(r.team_id);
    if (r.link === 'coach') cd.coachTeams.add(r.team_id);
  }
  const rows: any[] = [];
  for (const [email, cd] of cands) {
    const starTeams = [...cd.teams].filter(id => byTeam.has(id));
    if (!starTeams.length) continue;
    const coachStarTeams = [...cd.coachTeams].filter(id => byTeam.has(id));
    if (coachStarTeams.length) {
      rows.push({
        audience: 'coach', email, first_name: cd.first,
        team_ids: coachStarTeams.join(','),
        team_names: coachStarTeams.map(id => byTeam.get(id)!.name).join(', '),
        star_list: coachStarTeams.map(id => {
          const tm = byTeam.get(id)!;
          return `${tm.name}: ${tm.players.map(p => `${p.name} (${starText(p.stars)})`).join('; ')}`;
        }).join(' || '),
      });
      continue;
    }
    const ln = String(cd.last || '').trim().toLowerCase();
    const myPlayers: { name: string; stars: number }[] = [];
    if (ln) for (const id of starTeams) {
      for (const p of byTeam.get(id)!.players) {
        const toks = p.name.toLowerCase().split(/\s+/);
        if (toks[0] === ln || toks[toks.length - 1] === ln) myPlayers.push(p);
      }
    }
    rows.push({
      audience: myPlayers.length ? 'parent' : 'follower', email, first_name: cd.first,
      team_ids: starTeams.join(','),
      team_names: starTeams.map(id => byTeam.get(id)!.name).join(', '),
      star_list: myPlayers.map(p => `${p.name} (${starText(p.stars)})`).join('; '),
    });
  }
  const by: Record<string, number> = {};
  for (const r of rows) by[r.audience] = (by[r.audience] || 0) + 1;
  if (c.req.query('dry')) return c.json({ success: true, data: { would_insert: rows.length, by } });
  for (let i = 0; i < rows.length; i += 40) {
    await db.batch(rows.slice(i, i + 40).map(r => db.prepare(
      `INSERT OR IGNORE INTO lightsout_targets (audience, email, first_name, team_ids, team_names, star_list, status) VALUES (?, ?, ?, ?, ?, ?, 'chicago-catchup')`
    ).bind(r.audience, r.email, r.first_name, r.team_ids, r.team_names, r.star_list)));
  }
  return c.json({ success: true, data: { inserted: rows.length, by } });
});

// Admin: corrected-graphic apology to Chicago families whose confirmation
// email carried the St. Louis share graphic (share route was not
// city-aware until 12/6). Idempotent per row; ?v=chi on the image URL
// forces mail proxies (Gmail) to fetch the fixed render instead of a
// cached St. Louis one.
const graphicApologyEmail = (row: any) => {
  const first = String(row.player_name || '').trim().split(/\s+/)[0] || 'your player';
  const img = `https://uht.chad-157.workers.dev/api/lights-out/share/${row.id}.png?v=chi`;
  const subject = `Corrected: ${row.player_name}'s official Lights Out CHICAGO graphic`;
  const html = emailShell(`
    <p style="margin:0 0 14px;">Quick fix from us. The official graphic in ${first}'s confirmation email went out with the St. Louis dates on it. Our mistake, and it is fixed.</p>
    <p style="margin:0 0 14px;">${first} is registered for <b style="color:#39ff14;">Lights Out CHICAGO - June 4-6, 2027 in Rosemont, IL.</b></p>
    <p style="margin:0 0 10px;">Here is the corrected graphic. Press and hold (or right click) to save it, then post it anywhere and tag <b style="color:#39ff14;">@ultimatetournaments</b> - we share our favorites.</p>
    <a href="${img}" style="display:block;margin:0 0 14px;">
      <img src="${img}" width="100%" style="max-width:512px;border-radius:14px;display:block;margin:0 auto;" alt="${row.player_name} is officially registered for the Lights Out Invitational - Chicago" />
    </a>
    <p style="margin:0;">Sorry for the mix-up - see you under the blacklights in Chicago.</p>
  `, CHICAGO_LOGO);
  return { subject, html };
};
lightsOutRoutes.post('/admin/chicago-graphic-apology', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  try { await db.prepare('ALTER TABLE lights_out_registrations ADD COLUMN chicago_graphic_apology_at TEXT').run(); } catch {}
  const pending = () => db.prepare(`
    SELECT id, player_name, email FROM lights_out_registrations
    WHERE COALESCE(location,'stl') = 'chicago' AND status = 'approved'
      AND email IS NOT NULL AND email != '' AND chicago_graphic_apology_at IS NULL
    ORDER BY created_at, id
  `).all<any>();

  const body = await c.req.json().catch(() => ({} as any));
  const test = String(c.req.query('test') || body?.test || '').trim();
  if (test) {
    const rows = (await pending()).results || [];
    if (!rows.length) return c.json({ success: false, error: 'No rows to sample' }, 404);
    const m = graphicApologyEmail(rows[0]);
    await sendEmail(c.env, test, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true, data: { test, sampled: rows[0].player_name } });
  }
  if (c.req.query('dry') || body?.dry) {
    return c.json({ success: true, data: { remaining: ((await pending()).results || []).length } });
  }

  const rows = ((await pending()).results || []).slice(0, 20);
  const supp = await unsubscribedSet(db, rows.map((r: any) => r.email));
  let sent = 0;
  for (const row of rows) {
    if (supp.has(String(row.email || '').toLowerCase())) {
      await db.prepare(`UPDATE lights_out_registrations SET chicago_graphic_apology_at = 'skipped-unsubscribed' WHERE id = ?`).bind(row.id).run();
      continue;
    }
    const m = graphicApologyEmail(row);
    await sendEmail(c.env, row.email, m.subject, m.html);
    await db.prepare(`UPDATE lights_out_registrations SET chicago_graphic_apology_at = datetime('now') WHERE id = ?`).bind(row.id).run();
    sent++;
    await new Promise(res => setTimeout(res, 650));
  }
  const left = ((await pending()).results || []).length;
  return c.json({ success: true, data: { sent, remaining: left } });
});

// Admin: send yourself a copy of the acceptance email for any eligible row
lightsOutRoutes.post('/admin/test-approved-email', authMiddleware, requireRole('admin', 'director'),
  zValidator('json', z.object({ registrationId: z.string().min(1), to: z.string().email() })), async (c) => {
    const { registrationId, to } = c.req.valid('json');
    const row = await c.env.DB.prepare(
      `SELECT r.*, e.name as star_event_name FROM lights_out_registrations r
       LEFT JOIN events e ON e.id = r.star_event_id WHERE r.id = ?`
    ).bind(registrationId).first<any>();
    if (!row) return c.json({ success: false, error: 'Registration not found' }, 404);
    const m = approvedEmail(row, registrationId);
    await sendEmail(c.env, to, `[TEST] ${m.subject}`, m.html);
    return c.json({ success: true });
  });

// ==========================================
// Abandoned checkout nudge: families who started registration but never
// paid get ONE reminder with a fresh Stripe link straight to checkout.
// Runs daily from the Lights Out sweep and on demand from the admin panel.
// ==========================================
export async function remindIncompleteCheckouts(env: Env): Promise<{ sent: number; skipped: number }> {
  const db = env.DB;
  const rows = (await db.prepare(`
    SELECT * FROM lights_out_registrations
    WHERE status = 'pending_payment' AND paid_at IS NULL
      AND payment_reminder_at IS NULL
      AND created_at <= datetime('now', '-45 minutes')
      AND created_at >= '2026-11-13'
  `).all()).results || [];

  let sent = 0, skipped = 0;
  const supp = await unsubscribedSet(db, (rows as any[]).map((r: any) => r.email));
  for (const r of rows as any[]) {
    if (supp.has(String(r.email || '').toLowerCase())) {
      await db.prepare(`UPDATE lights_out_registrations SET payment_reminder_at = datetime('now') WHERE id = ?`).bind(r.id).run();
      skipped++;
      continue;
    }
    // Same family already completed a registration - no nudge needed
    const alreadyPaid = await db.prepare(
      `SELECT 1 as x FROM lights_out_registrations WHERE email = ? AND paid_at IS NOT NULL LIMIT 1`
    ).bind(r.email).first<any>();
    if (alreadyPaid) {
      await db.prepare(`UPDATE lights_out_registrations SET payment_reminder_at = datetime('now') WHERE id = ?`).bind(r.id).run();
      skipped++;
      continue;
    }

    const isDeposit = r.payment_plan === 'deposit';
    const chargeCents = isDeposit ? LIGHTS_OUT_DEPOSIT_CENTS : LIGHTS_OUT_PRICE_CENTS;
    const stripeResponse = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${(env as any).STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        'mode': 'payment',
        'success_url': `${locOf(r.location).page}?reg=${r.id}&session_id={CHECKOUT_SESSION_ID}`,
        'cancel_url': `${locOf(r.location).page}?cancelled=1`,
        'customer_email': String(r.email),
        'line_items[0][price_data][currency]': 'usd',
        'line_items[0][price_data][unit_amount]': String(chargeCents),
        'line_items[0][price_data][product_data][name]': isDeposit ? `Lights Out Invitational${locOf(r.location).productSuffix} - $200 Non-Refundable Deposit` : `Lights Out Invitational${locOf(r.location).productSuffix} - Player Registration (Paid in Full)`,
        'line_items[0][price_data][product_data][description]': `${r.player_name} · ${locOf(r.location).stripeCity} · jerseys, stick, puck, tee and duffle included${isDeposit ? ' · $350 balance due before the event' : ''}`,
        'line_items[0][quantity]': '1',
        'metadata[lights_out_reg_id]': String(r.id),
        'metadata[player_name]': String(r.player_name),
        'payment_intent_data[metadata][lights_out_reg_id]': String(r.id),
      }).toString(),
    });
    const session = await stripeResponse.json() as any;
    if (!stripeResponse.ok || !session?.url) continue;

    const first = String(r.player_name).trim().split(/\s+/)[0] || 'your player';
    await sendEmail(env, String(r.email), `${first}'s Lights Out spot is not locked in yet`,
      emailShell(`
        <h2 style="margin:0 0 14px;color:#39ff14;font-size:19px;">One step left</h2>
        <p style="margin:0 0 14px;">Hi ${r.parent_name},</p>
        <p style="margin:0 0 14px;">You started <b style="color:#7fd8ff;">${r.player_name}</b>'s registration for the Lights Out Invitational - ${locOf(r.location).whenWhere} - but the payment never went through, so the spot is not locked in yet.</p>
        <p style="margin:0 0 14px;">A heads up on timing: registrations are moving fast, and at this pace the event will be sold out this week. ${isDeposit ? 'The $200 non-refundable deposit is all it takes to hold the spot.' : ''}</p>
        <p style="margin:0 0 16px;text-align:center;">
          <a href="${session.url}" style="display:inline-block;background:#39ff14;color:#04091a;text-decoration:none;font-weight:bold;padding:14px 36px;border-radius:10px;font-size:15px;">${isDeposit ? 'FINISH PAYMENT - $200 DEPOSIT' : 'FINISH PAYMENT - $550'}</a>
        </p>
        <p style="margin:0 0 14px;color:#9fb3cc;font-size:13px;">That button goes straight to secure Stripe checkout for ${first} - nothing to fill out again. Want to switch between deposit and paying in full? Just register again at <a href="https://ultimatetournaments.com/lights-out?register=1" style="color:#00ccff;">ultimatetournaments.com/lights-out</a>.</p>
        <p style="margin:0;">See you in the dark.<br/><br/>Johnny<br/>Ultimate Hockey Tournaments</p>
      `, logoFor(locOf(r.location))));
    await db.prepare(`UPDATE lights_out_registrations SET payment_reminder_at = datetime('now'), stripe_session_id = ? WHERE id = ?`)
      .bind(session.id, r.id).run();
    sent++;
  }
  return { sent, skipped };
}

lightsOutRoutes.post('/admin/remind-incomplete', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const result = await remindIncompleteCheckouts(c.env);
  return c.json({ success: true, data: result });
});

// ==========================================
// Shareable "I'M IN" social graphic (1080x1080 PNG), personalized per
// player. Linked from the acceptance email so families can post it, and
// from the admin list so staff can see each one.
// ==========================================
lightsOutRoutes.get('/share/:id', async (c) => {
  const id = String(c.req.param('id') || '').replace(/\.png$/i, '');
  const row = await c.env.DB.prepare(
    `SELECT player_name, team_name, status, paid_at, location FROM lights_out_registrations WHERE id = ?`
  ).bind(id).first<any>();
  // Only players who are actually in (paid or approved) get a graphic
  if (!row || !(row.paid_at || ['approved', 'pending'].includes(String(row.status)))) {
    return c.text('Not found', 404);
  }
  const isChicago = String(row.location || 'stl') === 'chicago';

  const cache = (caches as any).default;
  // v4: bump to invalidate cached renders after design changes
  // (v4 = city-aware: Chicago rows had been rendering with St. Louis art)
  const keyUrl = new URL(c.req.url);
  // City in the key: switching a player's city must re-render their graphic
  keyUrl.searchParams.set('design', 'v4-' + (isChicago ? 'chi' : 'stl'));
  const cacheKey = new Request(keyUrl.toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const [bold, semi, logoBuf, arenaBuf] = await Promise.all([
    fetch('https://fonts.gstatic.com/s/rajdhani/v17/LDI2apCSOBg7S-QT7pa8FsOs.ttf').then(r => r.arrayBuffer()),
    fetch('https://fonts.gstatic.com/s/rajdhani/v17/LDI2apCSOBg7S-QT7pbYF8Os.ttf').then(r => r.arrayBuffer()),
    fetch(isChicago ? 'https://ultimatetournaments.com/lights-out-chicago-logo.png' : 'https://ultimatetournaments.com/lights-out-logo.png').then(r => r.arrayBuffer()).catch(() => null),
    fetch('https://ultimatetournaments.com/lights-out-arena.jpg').then(r => r.arrayBuffer()).catch(() => null),
  ]);
  const toB64 = (buf: ArrayBuffer | null, mime: string): string => {
    if (!buf) return '';
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return `data:${mime};base64,${btoa(bin)}`;
  };
  const logoB64 = toB64(logoBuf, 'image/png');
  const arenaB64 = toB64(arenaBuf, 'image/jpeg');

  const name = String(row.player_name || '').toUpperCase();
  const team = String(row.team_name || '').toUpperCase();
  const nameSize = name.length > 18 ? 72 : name.length > 12 ? 92 : 108;

  const html = `
  <div style="position:relative;display:flex;flex-direction:column;width:1080px;height:1080px;background:#04091a;align-items:center;justify-content:center;font-family:Rajdhani;">
    ${arenaB64 ? `<img src="${arenaB64}" width="1080" height="1080" style="position:absolute;top:0;left:0;width:1080px;height:1080px;object-fit:cover;" />` : ''}
    <div style="position:absolute;top:0;left:0;display:flex;width:1080px;height:1080px;background:rgba(4,9,26,.62);background-image:radial-gradient(circle at 20% 15%, rgba(0,204,255,.18), transparent 45%),radial-gradient(circle at 80% 85%, rgba(57,255,20,.16), transparent 45%);"></div>
    <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:980px;height:980px;border:3px solid rgba(57,255,20,.55);border-radius:36px;background:rgba(4,9,26,.72);">
      ${logoB64 ? `<img src="${logoB64}" style="${isChicago ? 'width:430px;height:287px;' : 'width:300px;height:300px;'}object-fit:contain;margin-bottom:6px;" />` : ''}
      <div style="display:flex;font-size:34px;font-weight:600;letter-spacing:14px;color:#7fd8ff;margin-bottom:26px;">OFFICIALLY REGISTERED</div>
      <div style="display:flex;font-size:${nameSize}px;font-weight:700;letter-spacing:6px;color:#ffffff;text-shadow:0 0 28px rgba(0,204,255,.9);text-align:center;max-width:900px;">${name}</div>
      <div style="display:flex;font-size:36px;font-weight:600;letter-spacing:4px;color:rgba(255,255,255,.75);margin-top:14px;text-align:center;max-width:880px;">${team}</div>
      <div style="display:flex;width:520px;height:3px;background:linear-gradient(90deg, transparent, rgba(57,255,20,.8), transparent);margin:38px 0;"></div>
      <div style="display:flex;font-size:58px;font-weight:700;letter-spacing:10px;color:#39ff14;text-shadow:0 0 34px rgba(57,255,20,.95);">I AM IN</div>
      <div style="display:flex;font-size:35px;font-weight:600;letter-spacing:6px;color:#ffffff;margin-top:22px;">${isChicago ? 'JUNE 4-6, 2027 · ROSEMONT (CHICAGO)' : 'JUNE 11-13, 2027 · ST. LOUIS'}</div>
      <div style="display:flex;font-size:26px;font-weight:600;letter-spacing:4px;color:rgba(127,216,255,.85);margin-top:16px;">${isChicago ? "UHT'S GLOW-IN-THE-DARK HOCKEY TOURNAMENT - CHICAGO EDITION" : "UHT'S FIRST GLOW-IN-THE-DARK HOCKEY TOURNAMENT"}</div>
      <div style="display:flex;font-size:24px;font-weight:600;letter-spacing:3px;color:rgba(255,255,255,.45);margin-top:30px;">${isChicago ? 'ULTIMATETOURNAMENTS.COM/LIGHTS-OUT/CHICAGO' : 'ULTIMATETOURNAMENTS.COM/LIGHTS-OUT'}</div>
    </div>
  </div>`;

  const img = new ImageResponse(html, {
    width: 1080,
    height: 1080,
    fonts: [
      { name: 'Rajdhani', data: bold, weight: 700 },
      { name: 'Rajdhani', data: semi, weight: 600 },
    ],
  });
  const body = await img.arrayBuffer();
  const resp = new Response(body, {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
    },
  });
  c.executionCtx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
});
