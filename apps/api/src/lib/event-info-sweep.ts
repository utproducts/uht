/**
 * Daily sweep: send the 30-days-out event info email.
 *
 * Runs from the Worker cron. For every event whose start_date is exactly 30
 * days away, sends the event_info_30day template to each active registration's
 * coach/manager emails. Idempotent via automated_email_log, so the sweep can
 * run every cron tick during its send-hour window without double-sending.
 */

import { buildEventInfoHtml } from './event-info-email';
import { getEventResolvedFields, replaceVars, isTemplateEnabled } from './template-overrides';

const TEMPLATE_ID = 'event_info_30day';
const FROM = 'Ultimate Hockey Tournaments <johnny@ultimatetournaments.com>';
const REPLY_TO = 'johnny@ultimatetournaments.com';
// Staff copies of every tournament guide that goes out (Johnny, 9/26)


/*
  Every guide send is recorded under a per-event campaign in email_campaigns /
  email_sends, so staff can see recipients and opens on the Email Campaigns
  page like any other send (the Resend webhook matches by message id).
*/
async function guideCampaignFor(db: any, event: any, subjectTemplate: string): Promise<string> {
  const name = `Tournament Guide - ${event.name}`;
  const existing = await db.prepare('SELECT id FROM email_campaigns WHERE name = ?').bind(name).first();
  if (existing) return existing.id as string;
  const id = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO email_campaigns (id, name, subject, body_html, template_type, status, sent_at)
    VALUES (?, ?, ?, ?, 'custom', 'sent', datetime('now'))
  `).bind(id, name, subjectTemplate,
    '<p>Automated tournament guide - each team receives its own personalized copy (roster status, payment status, rinks).</p>').run();
  return id;
}

export async function recordCampaignSend(db: any, campaignId: string, email: string, name: string, resendId: string | null) {
  try {
    let contact = await db.prepare('SELECT id FROM contacts WHERE LOWER(email) = ?').bind(email.toLowerCase()).first();
    let contactId = contact?.id as string | undefined;
    if (!contactId) {
      contactId = crypto.randomUUID().replace(/-/g, '');
      const parts = (name || '').split(' ');
      await db.prepare("INSERT INTO contacts (id, email, first_name, last_name, source) VALUES (?, ?, ?, ?, 'registration')")
        .bind(contactId, email.toLowerCase(), parts[0] || null, parts.slice(1).join(' ') || null).run();
    }
    await db.prepare("INSERT INTO email_sends (id, campaign_id, contact_id, sendgrid_message_id, status) VALUES (?, ?, ?, ?, 'sent')")
      .bind(crypto.randomUUID().replace(/-/g, ''), campaignId, contactId, resendId, ).run();
    await db.prepare('UPDATE email_campaigns SET total_sent = total_sent + 1, updated_at = datetime(\'now\') WHERE id = ?').bind(campaignId).run();
  } catch (e: any) {
    console.error('Guide campaign bookkeeping failed (send still went out):', e?.message);
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

function fmtRange(start: string, end?: string | null): string {
  const [sy, sm, sd] = start.slice(0, 10).split('-').map(Number);
  if (!end) return fmtDate(start);
  const [ey, em, ed] = end.slice(0, 10).split('-').map(Number);
  if (sy === ey && sm === em) return `${MONTHS[sm - 1]} ${sd} - ${ed}, ${sy}`;
  if (sy === ey) return `${MONTHS[sm - 1]} ${sd} - ${MONTHS[em - 1]} ${ed}, ${sy}`;
  return `${fmtDate(start)} - ${fmtDate(end)}`;
}

// Johnny asked OFF the per-email BCC but still wants one copy per blast
async function sendBlastCopy(env: any, subject: string, html: string, sent: number) {
  if (sent <= 0) return;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.RESEND_API}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: ['johnny@ultimatetournaments.com', 'john@ultimatetournaments.com'], subject: `[Blast copy - ${sent} sent] ${subject}`, html }),
    });
  } catch {}
}

const emailRe = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** Gather everything the email needs for one event (shared by sweep + preview) */
export async function getEventInfoContext(db: any, event: any) {
  // Rinks/venues attached to the event; fall back to venues of scheduled games
  let venues = (await db.prepare(`
    SELECT v.name, v.address, v.city, v.state
    FROM event_venues ev JOIN venues v ON v.id = ev.venue_id
    WHERE ev.event_id = ? ORDER BY ev.is_primary DESC, ev.sort_order
  `).bind(event.id).all()).results || [];
  if (venues.length === 0) {
    venues = (await db.prepare(`
      SELECT DISTINCT v.name, v.address, v.city, v.state
      FROM games g
      JOIN venue_rinks vr ON vr.id = g.rink_id
      JOIN venues v ON v.id = vr.venue_id
      WHERE g.event_id = ?
    `).bind(event.id).all()).results || [];
  }

  // Schedule email date: 9 days before start (the Wednesday the week
  // before a Friday event - 10 was a miscalculation, per Chad 10/14)
  const start = new Date(`${event.start_date.slice(0, 10)}T12:00:00Z`);
  const sched = new Date(start.getTime() - 9 * 86400_000);
  const scheduleDate = `${MONTHS[sched.getUTCMonth()]} ${sched.getUTCDate()}`;

  return {
    eventName: event.name as string,
    eventDates: fmtRange(event.start_date, event.end_date),
    eventCity: [event.city, event.state].filter(Boolean).join(', '),
    eventUrl: event.slug ? `https://ultimatetournaments.com/events/${event.slug}` : 'https://ultimatetournaments.com/events',
    rinks: venues as { name: string; address?: string; city?: string; state?: string }[],
    scheduleDate,
  };
}

/** Roster size for a registration's team (0 = no roster online) */
async function rosterCountFor(db: any, reg: any): Promise<number> {
  let teamId = reg.team_id as string | null;
  if (!teamId && reg.team_name) {
    const t = await db.prepare('SELECT id FROM teams WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1')
      .bind(reg.team_name).first() as any;
    teamId = t?.id || null;
  }
  if (!teamId) return 0;
  const row = await db.prepare(
    "SELECT COUNT(*) as n FROM team_players WHERE team_id = ? AND status != 'inactive'"
  ).bind(teamId).first() as any;
  return row?.n || 0;
}

/**
 * Send the tournament guide for ONE event to every active registration's
 * coach/manager emails. Idempotent per recipient (automated_email_log), so a
 * repeat call only reaches registrations/emails that have not gotten it yet.
 * Used by the daily 30-day sweep AND the manual Send button on the admin
 * event page.
 */
/*
  Render the exact guide a specific registration receives - used by the
  admin send-test so staff can see real customer copies, not sample data.
*/
export async function buildGuideForRegistration(env: any, registrationId: string): Promise<{ subject: string; html: string; teamName: string } | null> {
  const db = env.DB;
  const reg = await db.prepare(`
    SELECT er.*, t.head_coach_email FROM event_registrations er
    LEFT JOIN teams t ON t.id = er.team_id
    WHERE er.id = ?
  `).bind(registrationId).first();
  if (!reg) return null;
  const event = await db.prepare('SELECT * FROM events WHERE id = ?').bind(reg.event_id).first();
  if (!event) return null;

  const fields = await getEventResolvedFields(db, TEMPLATE_ID, event.id);
  const ctx = await getEventInfoContext(db, event);
  const rosterCount = await rosterCountFor(db, reg);
  const vars = {
    eventName: ctx.eventName,
    teamName: reg.team_name || 'Your Team',
    eventDates: ctx.eventDates,
    eventCity: ctx.eventCity,
    scheduleDate: ctx.scheduleDate,
  };
  return {
    subject: replaceVars(fields.subject, vars),
    teamName: reg.team_name || 'Your Team',
    html: buildEventInfoHtml({
      ...ctx,
      teamName: reg.team_name || 'Your Team',
      ageGroup: reg.age_group,
      division: reg.division,
      rosterCount,
      isPaid: reg.payment_status === 'paid',
      payUrl: `https://ultimatetournaments.com/pay?reg=${reg.id}`,
      _overrides: fields,
    }),
  };
}

export async function sendEventInfoForEvent(env: any, event: any, opts?: { resend?: boolean; maxSends?: number }): Promise<{ teams: number; sent: number; skipped: number; no_email: number; remaining: number }> {
  const db = env.DB;
  // APPROVED teams only (Chad, 9/26) — pending/unapproved teams never get the guide
  const regs = (await db.prepare(`
    SELECT er.*, t.head_coach_email
    FROM event_registrations er
    LEFT JOIN teams t ON t.id = er.team_id
    WHERE er.event_id = ? AND er.status = 'approved'
  `).bind(event.id).all()).results || [];

  return sendEventInfoToRegs(env, event, regs, opts);
}

/**
 * Instant trigger: a registration just got APPROVED. If its event starts
 * within the next 30 days, send that team its guide right away instead of
 * making it wait for a sweep that already passed.
 */
export async function sendEventInfoOnApproval(env: any, registrationId: string): Promise<{ sent: number } | null> {
  const db = env.DB;
  if (!(await isTemplateEnabled(db, TEMPLATE_ID))) return null; // automation paused
  const reg = await db.prepare(`
    SELECT er.*, t.head_coach_email
    FROM event_registrations er
    LEFT JOIN teams t ON t.id = er.team_id
    WHERE er.id = ? AND er.status = 'approved'
  `).bind(registrationId).first();
  if (!reg) return null;

  const event = await db.prepare(`
    SELECT * FROM events
    WHERE id = ? AND COALESCE(is_test, 0) = 0
      AND date(start_date) >= date('now')
      AND date(start_date) <= date('now', '+30 days')
  `).bind(reg.event_id).first();
  if (!event) return null;

  const r = await sendEventInfoToRegs(env, event, [reg]);
  return { sent: r.sent };
}

// opts.resend (Chad, 12/20/26): send to everyone AGAIN - for when the guide
// content had a mistake and the fixed version must go back out. Staff only;
// the sweep never resends. Resends run in resumable waves: each send
// re-stamps the log, and a recipient stamped within the last 5 minutes is
// skipped - so repeat calls (batch cap, crash, double click, page refresh)
// pick up where the last one stopped without double-sending. maxSends caps
// emails per call to stay under Worker subrequest limits on big events;
// out.remaining tells the caller to call again.
async function sendEventInfoToRegs(env: any, event: any, regs: any[], opts?: { resend?: boolean; maxSends?: number }): Promise<{ teams: number; sent: number; skipped: number; no_email: number; remaining: number }> {
  const db = env.DB;
  const out = { teams: 0, sent: 0, skipped: 0, no_email: 0, remaining: 0 };
  const budget = opts?.maxSends || Number.POSITIVE_INFINITY;
  const fields = await getEventResolvedFields(db, TEMPLATE_ID, event.id);
  const ctx = await getEventInfoContext(db, event);
  const campaignId = await guideCampaignFor(db, event, fields.subject);

  let lastSample: { subject: string; html: string } | null = null;
  for (const reg of regs) {
    out.teams++;
    // One send wave per call stays well under subrequest limits for
    // realistic event sizes (30-40 teams x ~2 emails); the idempotency log
    // lets a repeat call finish anything a first call could not.
    const recipients = [...new Set(
      [reg.email1, reg.email2, reg.coach_email, reg.head_coach_email]
        .map((e: string | null) => (e || '').trim().toLowerCase())
        .filter((e: string) => emailRe.test(e) && !e.includes('..'))
    )];
    if (recipients.length === 0) { out.no_email++; continue; }

    // Which addresses still need this wave? Decided up front so a
    // budget-exhausted call can report what is left without building html
    const pending: string[] = [];
    for (const email of recipients) {
      const row = await db.prepare(
        "SELECT sent_at, CASE WHEN sent_at > datetime('now', '-5 minutes') THEN 1 ELSE 0 END as fresh FROM automated_email_log WHERE template_id = ? AND registration_id = ? AND email = ?"
      ).bind(TEMPLATE_ID, reg.id, email).first();
      if (!opts?.resend) {
        if (row) { out.skipped++; continue; }
      } else if (row && row.fresh) {
        out.skipped++; continue; // stamped minutes ago = this wave already reached them
      }
      pending.push(email);
    }
    if (pending.length === 0) continue;
    if (out.sent >= budget) { out.remaining += pending.length; continue; }

    const rosterCount = await rosterCountFor(db, reg);
    const vars = {
      eventName: ctx.eventName,
      teamName: reg.team_name || 'Your Team',
      eventDates: ctx.eventDates,
      eventCity: ctx.eventCity,
      scheduleDate: ctx.scheduleDate,
    };
    const subject = replaceVars(fields.subject, vars);
    const html = buildEventInfoHtml({
      ...ctx,
      teamName: reg.team_name || 'Your Team',
      ageGroup: reg.age_group,
      division: reg.division,
      rosterCount,
      isPaid: reg.payment_status === 'paid',
      payUrl: `https://ultimatetournaments.com/pay?reg=${reg.id}`,
      _overrides: fields,
    });

    for (const email of pending) {
      if (out.sent >= budget) { out.remaining++; continue; }

      try {
        const resp = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${env.RESEND_API}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: FROM, reply_to: REPLY_TO, to: [email], subject, html }),
        });
        if (!resp.ok) {
          console.error(`30-day email failed for ${email}: ${resp.status} ${await resp.text()}`);
          continue; // no log row — retried on the next call/tick
        }
        const respJson = await resp.json().catch(() => null) as any;
        await db.prepare(
          'INSERT OR IGNORE INTO automated_email_log (template_id, event_id, registration_id, email) VALUES (?, ?, ?, ?)'
        ).bind(TEMPLATE_ID, event.id, reg.id, email).run();
        if (opts?.resend) {
          // Refresh the log stamp so "last sent" on the admin card reflects
          // the resend (INSERT OR IGNORE keeps the original row otherwise)
          await db.prepare(
            "UPDATE automated_email_log SET sent_at = datetime('now') WHERE template_id = ? AND registration_id = ? AND email = ?"
          ).bind(TEMPLATE_ID, reg.id, email).run();
        }
        await recordCampaignSend(db, campaignId, email, `${reg.team_name || ''}`, respJson?.id || null);
        out.sent++;
        lastSample = { subject, html };
      } catch (e: any) {
        console.error(`30-day email error for ${email}:`, e?.message || String(e));
      }
    }
  }

  // One staff blast copy per blast, not per wave: on a batched resend only
  // the final call (nothing remaining) sends it
  if (lastSample && out.remaining === 0) await sendBlastCopy(env, lastSample.subject, lastSample.html, out.sent);
  return out;
}

export async function runEventInfo30DaySweep(env: any): Promise<{ events: number; sent: number; skipped: number }> {
  const db = env.DB;
  const out = { events: 0, sent: 0, skipped: 0 };
  if (!(await isTemplateEnabled(db, TEMPLATE_ID))) return out; // automation paused

  const events = (await db.prepare(`
    SELECT * FROM events
    WHERE date(start_date) = date('now', '+30 days')
      AND COALESCE(is_test, 0) = 0
  `).all()).results || [];

  for (const event of events) {
    out.events++;
    const r = await sendEventInfoForEvent(env, event);
    out.sent += r.sent;
    out.skipped += r.skipped;
  }

  return out;
}
