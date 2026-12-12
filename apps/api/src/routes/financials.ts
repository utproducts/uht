import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Env } from '../types';
import { authMiddleware, requireRole, isDataRestricted } from '../middleware/auth';

export const financialRoutes = new Hono<{ Bindings: Env }>();

// ==========================================
// SETUP: Create expense tables if not exist
// ==========================================
financialRoutes.post('/setup-tables', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const results: string[] = [];

  const statements = [
    `CREATE TABLE IF NOT EXISTS event_expenses (
      id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      event_id TEXT NOT NULL REFERENCES events(id),
      category TEXT NOT NULL CHECK(category IN ('rink_rental', 'referees', 'trophies', 'hotel_costs', 'marketing', 'travel', 'supplies', 'insurance', 'staff', 'other')),
      description TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      vendor TEXT,
      date TEXT,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_event_expenses_event ON event_expenses(event_id)`,
    `CREATE INDEX IF NOT EXISTS idx_event_expenses_category ON event_expenses(category)`,
    `CREATE TABLE IF NOT EXISTS hotel_rebates (
      id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      event_id TEXT NOT NULL REFERENCES events(id),
      hotel_name TEXT NOT NULL,
      city TEXT,
      state TEXT,
      rebate_type TEXT NOT NULL CHECK(rebate_type IN ('per_night', 'flat_fee', 'percentage', 'other')),
      rate_amount REAL,
      room_nights INTEGER,
      total_rebate_cents INTEGER NOT NULL,
      notes TEXT,
      date_received TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_hotel_rebates_event ON hotel_rebates(event_id)`,
    `CREATE INDEX IF NOT EXISTS idx_hotel_rebates_city ON hotel_rebates(city)`,
  ];

  for (const stmt of statements) {
    try {
      await db.prepare(stmt).run();
      results.push('OK');
    } catch (e: any) {
      results.push(`ERR: ${e.message}`);
    }
  }

  return c.json({ success: true, data: { results } });
});

// ==========================================
// EXPENSES: CRUD
// ==========================================
const expenseSchema = z.object({
  event_id: z.string(),
  category: z.enum(['rink_rental', 'referees', 'trophies', 'hotel_costs', 'marketing', 'travel', 'supplies', 'insurance', 'staff', 'other']),
  description: z.string().min(1),
  amount_cents: z.number().int(),
  vendor: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

// List expenses for an event
financialRoutes.get('/expenses/:eventId', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const eventId = c.req.param('eventId');
  try {
    const result = await db.prepare(`
      SELECT * FROM event_expenses WHERE event_id = ? ORDER BY category ASC, date DESC
    `).bind(eventId).all();
    return c.json({ success: true, data: result.results });
  } catch (e: any) {
    return c.json({ success: true, data: [] });
  }
});

// Create expense
financialRoutes.post('/expenses', authMiddleware, requireRole('admin'), zValidator('json', expenseSchema), async (c) => {
  const db = c.env.DB;
  const data = c.req.valid('json');
  const id = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO event_expenses (id, event_id, category, description, amount_cents, vendor, date, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, data.event_id, data.category, data.description, data.amount_cents, data.vendor || null, data.date || null, data.notes || null).run();

  const row = await db.prepare('SELECT * FROM event_expenses WHERE id = ?').bind(id).first();
  return c.json({ success: true, data: row });
});

// Update expense
financialRoutes.patch('/expenses/:id', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  const body = await c.req.json() as Record<string, any>;

  const allowed = ['category', 'description', 'amount_cents', 'vendor', 'date', 'notes'];
  const sets: string[] = [];
  const params: any[] = [];
  for (const key of allowed) {
    if (body[key] !== undefined) {
      sets.push(`${key} = ?`);
      params.push(body[key]);
    }
  }
  if (sets.length === 0) return c.json({ error: 'No fields to update' }, 400);

  sets.push("updated_at = datetime('now')");
  params.push(id);
  await db.prepare(`UPDATE event_expenses SET ${sets.join(', ')} WHERE id = ?`).bind(...params).run();
  const row = await db.prepare('SELECT * FROM event_expenses WHERE id = ?').bind(id).first();
  return c.json({ success: true, data: row });
});

// Delete expense
financialRoutes.delete('/expenses/:id', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  await db.prepare('DELETE FROM event_expenses WHERE id = ?').bind(id).run();
  return c.json({ success: true });
});

// ==========================================
// HOTEL REBATES: CRUD
// ==========================================
const rebateSchema = z.object({
  event_id: z.string(),
  hotel_name: z.string().min(1),
  city: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  rebate_type: z.enum(['per_night', 'flat_fee', 'percentage', 'other']),
  rate_amount: z.number().nullable().optional(),
  room_nights: z.number().int().nullable().optional(),
  total_rebate_cents: z.number().int(),
  notes: z.string().nullable().optional(),
  date_received: z.string().nullable().optional(),
});

// List rebates for an event
financialRoutes.get('/rebates/:eventId', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const eventId = c.req.param('eventId');
  try {
    const result = await db.prepare(`
      SELECT * FROM hotel_rebates WHERE event_id = ? ORDER BY hotel_name ASC
    `).bind(eventId).all();
    return c.json({ success: true, data: result.results });
  } catch (e: any) {
    return c.json({ success: true, data: [] });
  }
});

// Create rebate
financialRoutes.post('/rebates', authMiddleware, requireRole('admin'), zValidator('json', rebateSchema), async (c) => {
  const db = c.env.DB;
  const data = c.req.valid('json');
  const id = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`
    INSERT INTO hotel_rebates (id, event_id, hotel_name, city, state, rebate_type, rate_amount, room_nights, total_rebate_cents, notes, date_received)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, data.event_id, data.hotel_name, data.city || null, data.state || null, data.rebate_type, data.rate_amount || null, data.room_nights || null, data.total_rebate_cents, data.notes || null, data.date_received || null).run();

  const row = await db.prepare('SELECT * FROM hotel_rebates WHERE id = ?').bind(id).first();
  return c.json({ success: true, data: row });
});

// Update rebate
financialRoutes.patch('/rebates/:id', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  const body = await c.req.json() as Record<string, any>;

  const allowed = ['hotel_name', 'city', 'state', 'rebate_type', 'rate_amount', 'room_nights', 'total_rebate_cents', 'notes', 'date_received'];
  const sets: string[] = [];
  const params: any[] = [];
  for (const key of allowed) {
    if (body[key] !== undefined) {
      sets.push(`${key} = ?`);
      params.push(body[key]);
    }
  }
  if (sets.length === 0) return c.json({ error: 'No fields to update' }, 400);

  sets.push("updated_at = datetime('now')");
  params.push(id);
  await db.prepare(`UPDATE hotel_rebates SET ${sets.join(', ')} WHERE id = ?`).bind(...params).run();
  const row = await db.prepare('SELECT * FROM hotel_rebates WHERE id = ?').bind(id).first();
  return c.json({ success: true, data: row });
});

// Delete rebate
financialRoutes.delete('/rebates/:id', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const id = c.req.param('id');
  await db.prepare('DELETE FROM hotel_rebates WHERE id = ?').bind(id).run();
  return c.json({ success: true });
});

// ==========================================
// REPORTS: Dashboard overview
// ==========================================

  // Expected revenue = money owed but not yet collected: approved teams whose
  // payment is not settled, division price minus discount minus what's paid
  const OWED_SQL = `
    SELECT COALESCE(SUM(MAX(0,
      COALESCE(NULLIF(ed.price_cents, 0), er.payment_amount_cents, 0)
      - COALESCE(er.discount_cents, 0)
      - MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)
    )), 0) as owed_cents,
    COUNT(CASE WHEN MAX(0,
      COALESCE(NULLIF(ed.price_cents, 0), er.payment_amount_cents, 0)
      - COALESCE(er.discount_cents, 0)
      - MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)
    ) > 0 THEN 1 END) as owing_teams
    FROM event_registrations er
    JOIN events e ON e.id = er.event_id
    LEFT JOIN event_divisions ed ON ed.id = er.event_division_id
    WHERE er.status = 'approved' AND er.payment_status NOT IN ('comp', 'paid')
      AND e.status NOT IN ('cancelled', 'draft')`;

financialRoutes.get('/dashboard', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const { year, season } = c.req.query();

  // Build date filter
  let dateFilter = '';
  const params: string[] = [];
  if (year) {
    dateFilter = `AND e.start_date >= ? AND e.start_date < ?`;
    params.push(`${year}-01-01`, `${parseInt(year) + 1}-01-01`);
  }
  if (season) {
    dateFilter += ` AND e.season = ?`;
    params.push(season);
  }

  // Revenue by event
  const revenueByEvent = await db.prepare(`
    SELECT e.id, e.name, e.city, e.state, e.start_date, e.end_date, e.season,
      (SELECT COUNT(*) FROM event_registrations er2 WHERE er2.event_id = e.id AND er2.status = 'approved') as team_count,
      (SELECT COALESCE(SUM(MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)),0) FROM event_registrations er WHERE er.event_id = e.id AND er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment')) as revenue_cents
    FROM events e
    WHERE e.status != 'cancelled' ${dateFilter}
    ORDER BY e.start_date DESC
  `).bind(...params).all();

  // Expenses by event
  let expensesByEvent: any[] = [];
  try {
    expensesByEvent = (await db.prepare(`
      SELECT ee.event_id, e.name as event_name, e.city, e.state, ee.category,
        SUM(ee.amount_cents) as total_cents
      FROM event_expenses ee
      JOIN events e ON e.id = ee.event_id
      WHERE 1=1 ${dateFilter.replace(/e\./g, 'e.')}
      GROUP BY ee.event_id, ee.category
      ORDER BY e.start_date DESC
    `).bind(...params).all()).results;
  } catch (e) { /* table may not exist yet */ }

  // Hotel rebates by event
  let rebatesByEvent: any[] = [];
  try {
    rebatesByEvent = (await db.prepare(`
      SELECT hr.event_id, e.name as event_name, e.city, e.state, hr.hotel_name,
        hr.total_rebate_cents, hr.room_nights
      FROM hotel_rebates hr
      JOIN events e ON e.id = hr.event_id
      WHERE 1=1 ${dateFilter.replace(/e\./g, 'e.')}
      ORDER BY e.start_date DESC
    `).bind(...params).all()).results;
  } catch (e) { /* table may not exist yet */ }

  // Revenue by city
  const revenueByCity = await db.prepare(`
    SELECT e.city, e.state,
      COUNT(DISTINCT e.id) as event_count,
      SUM((SELECT COUNT(*) FROM event_registrations er2 WHERE er2.event_id = e.id AND er2.status = 'approved')) as team_count,
      SUM((SELECT COALESCE(SUM(MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)),0) FROM event_registrations er WHERE er.event_id = e.id AND er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment'))) as revenue_cents
    FROM events e
    WHERE e.status != 'cancelled' ${dateFilter}
    GROUP BY e.city, e.state
    ORDER BY revenue_cents DESC
  `).bind(...params).all();

  // Revenue by month (for charts)
  const revenueByMonth = await db.prepare(`
    SELECT substr(er.created_at, 1, 7) as month,
      COUNT(DISTINCT er.event_id) as event_count,
      COUNT(CASE WHEN er.status = 'approved' THEN 1 END) as team_count,
      COALESCE(SUM(MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)), 0) as revenue_cents
    FROM event_registrations er
    JOIN events e ON e.id = er.event_id
    WHERE er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment') AND e.status != 'cancelled' ${dateFilter}
    GROUP BY substr(er.created_at, 1, 7)
    ORDER BY month ASC
  `).bind(...params).all();

  const outstandingRow = await db.prepare(OWED_SQL + ' ' + dateFilter).bind(...params).first<any>();
  const outstanding = { owed_cents: outstandingRow?.owed_cents || 0, owing_teams: outstandingRow?.owing_teams || 0 };

  // Registrations by city (for city breakdown)
  const regsByCity = await db.prepare(`
    SELECT e.city, e.state,
      COUNT(CASE WHEN r.status = 'approved' THEN 1 END) as total_teams,
      COUNT(CASE WHEN r.status = 'approved' AND r.payment_status = 'paid' THEN 1 END) as paid_teams,
      COUNT(CASE WHEN r.status = 'approved' AND r.payment_status != 'paid' THEN 1 END) as unpaid_teams
    FROM events e
    LEFT JOIN registrations r ON r.event_id = e.id
    WHERE 1=1 ${dateFilter}
    GROUP BY e.city, e.state
    ORDER BY total_teams DESC
  `).bind(...params).all();

  // Available seasons and years for filters
  const seasons = await db.prepare(`
    SELECT DISTINCT season FROM events WHERE season IS NOT NULL ORDER BY season DESC
  `).all();

  const years = await db.prepare(`
    SELECT DISTINCT substr(start_date, 1, 4) as year FROM events ORDER BY year DESC
  `).all();

  return c.json({
    success: true,
    data: {
      revenueByEvent: revenueByEvent.results,
      expensesByEvent,
      rebatesByEvent,
      revenueByCity: revenueByCity.results,
      revenueByMonth: revenueByMonth.results,
      outstanding: outstanding,
      regsByCity: regsByCity.results,
      filters: {
        seasons: seasons.results.map((s: any) => s.season),
        years: years.results.map((y: any) => y.year),
      },
    },
  });
});

// ==========================================
// REPORTS: Single event P&L
// ==========================================
financialRoutes.get('/event-pnl/:eventId', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const eventId = c.req.param('eventId');

  // Event info
  const event = await db.prepare('SELECT * FROM events WHERE id = ?').bind(eventId).first();
  if (!event) return c.json({ error: 'Event not found' }, 404);

  // Revenue from registrations
  const revenue = await db.prepare(`
    SELECT
      COUNT(CASE WHEN er.status = 'approved' THEN 1 END) as team_count,
      COUNT(CASE WHEN er.status = 'approved' AND er.payment_status = 'paid' THEN 1 END) as paid_teams,
      COUNT(CASE WHEN er.status = 'approved' AND er.payment_status != 'paid' THEN 1 END) as unpaid_teams,
      COALESCE(SUM(CASE WHEN er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment') THEN MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END) ELSE 0 END), 0) as total_revenue_cents,
      COALESCE(SUM(CASE WHEN er.status = 'approved' THEN COALESCE(ed.price_cents, er.payment_amount_cents, 0) ELSE 0 END), 0) as expected_revenue_cents
    FROM event_registrations er
    LEFT JOIN event_divisions ed ON ed.id = er.event_division_id
    WHERE er.event_id = ?
  `).bind(eventId).first();

  // Revenue by division
  const revenueByDivision = await db.prepare(`
    SELECT ed.age_group, ed.division_level, ed.price_cents as division_price,
      COUNT(CASE WHEN er.status = 'approved' THEN 1 END) as team_count,
      COALESCE(SUM(CASE WHEN er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment') THEN MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END) ELSE 0 END), 0) as revenue_cents
    FROM event_divisions ed
    LEFT JOIN event_registrations er ON er.event_division_id = ed.id
    WHERE ed.event_id = ?
    GROUP BY ed.id
    ORDER BY ed.age_group ASC
  `).bind(eventId).all();

  // Expenses
  let expenses: any[] = [];
  try {
    expenses = (await db.prepare(`
      SELECT * FROM event_expenses WHERE event_id = ? ORDER BY category ASC, amount_cents DESC
    `).bind(eventId).all()).results;
  } catch (e) {}

  // Expense totals by category
  let expenseTotals: any[] = [];
  try {
    expenseTotals = (await db.prepare(`
      SELECT category, SUM(amount_cents) as total_cents, COUNT(*) as line_items
      FROM event_expenses WHERE event_id = ?
      GROUP BY category ORDER BY total_cents DESC
    `).bind(eventId).all()).results;
  } catch (e) {}

  // Hotel rebates
  let rebates: any[] = [];
  try {
    rebates = (await db.prepare(`
      SELECT * FROM hotel_rebates WHERE event_id = ? ORDER BY total_rebate_cents DESC
    `).bind(eventId).all()).results;
  } catch (e) {}

  const totalExpenses = expenseTotals.reduce((sum: number, e: any) => sum + e.total_cents, 0);
  const totalRebates = rebates.reduce((sum: number, r: any) => sum + r.total_rebate_cents, 0);
  const totalRevenue = (revenue as any)?.total_revenue_cents || 0;

  return c.json({
    success: true,
    data: {
      event,
      revenue,
      revenueByDivision: revenueByDivision.results,
      expenses,
      expenseTotals,
      rebates,
      summary: {
        total_revenue_cents: totalRevenue,
        total_expenses_cents: totalExpenses,
        total_rebates_cents: totalRebates,
        net_income_cents: totalRevenue + totalRebates - totalExpenses,
      },
    },
  });
});

// Email the event P&L (logo header, event details, full breakdown)
financialRoutes.post('/event-pnl/:eventId/email', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const eventId = c.req.param('eventId');
  const body = await c.req.json().catch(() => ({})) as any;
  const to = String(body.to || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return c.json({ success: false, error: 'Valid recipient email required' }, 400);

  const ev = await db.prepare('SELECT * FROM events WHERE id = ?').bind(eventId).first<any>();
  if (!ev) return c.json({ success: false, error: 'Event not found' }, 404);

  const rev = await db.prepare(`
    SELECT COALESCE(SUM(CASE WHEN er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment') THEN MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END) ELSE 0 END), 0) as total
    FROM event_registrations er WHERE er.event_id = ?
  `).bind(eventId).first<any>();
  const expenses = (await db.prepare('SELECT * FROM event_expenses WHERE event_id = ? ORDER BY category, date').bind(eventId).all()).results || [];
  const rebates = (await db.prepare('SELECT * FROM hotel_rebates WHERE event_id = ? ORDER BY hotel_name').bind(eventId).all()).results || [];
  const totalExp = (expenses as any[]).reduce((s2, e) => s2 + (e.amount_cents || 0), 0);
  const totalReb = (rebates as any[]).reduce((s2, r) => s2 + (r.total_rebate_cents || 0), 0);
  const net = (rev?.total || 0) + totalReb - totalExp;
  const fmt = (cents: number) => '$' + ((cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
  const fd = (d: string) => d ? new Date(String(d).slice(0, 10) + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : '';
  const hotels = (rebates as any[]).filter(r => r.rebate_type !== 'other');
  const vendors = (rebates as any[]).filter(r => r.rebate_type === 'other');
  const line = (l: string, v: string, color = '#1d2b3d') => `<tr><td style="padding:5px 0;border-bottom:1px solid #f0f0f3;font-size:13px;color:#2a3c52;">${l}</td><td style="padding:5px 0;border-bottom:1px solid #f0f0f3;font-size:13px;font-weight:bold;color:${color};text-align:right;">${v}</td></tr>`;
  const section = (t: string) => `<tr><td colspan="2" style="padding:18px 0 6px;font-size:12px;font-weight:800;letter-spacing:2px;color:#003e79;border-bottom:2px solid #00ccff;">${t.toUpperCase()}</td></tr>`;

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f2f4f8;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:620px;margin:0 auto;padding:24px 14px;">
    <div style="background:#ffffff;border:2px solid #003e79;border-radius:18px;overflow:hidden;padding:26px;">
      <table role="presentation" width="100%" style="border-collapse:collapse;"><tr>
        ${ev.logo_url ? `<td width="76"><img src="${ev.logo_url}" width="68" style="display:block;" /></td>` : ''}
        <td style="padding-left:12px;">
          <div style="font-size:10px;letter-spacing:2.5px;color:#b8860b;font-weight:bold;">EVENT PROFIT &amp; LOSS</div>
          <div style="font-size:21px;font-weight:900;color:#003e79;">${ev.name}</div>
          <div style="font-size:12.5px;color:#5b6b80;">${fd(ev.start_date)}${ev.end_date && ev.end_date !== ev.start_date ? ' - ' + fd(ev.end_date) : ''} &middot; ${ev.city}, ${ev.state}</div>
        </td>
        <td width="50" align="right"><img src="https://ultimatetournaments.com/uht-logo.png" width="44" style="display:block;" /></td>
      </tr></table>
      <table role="presentation" width="100%" style="border-collapse:collapse;margin-top:14px;">
        ${section('Summary')}
        ${line('Registration revenue', fmt(rev?.total || 0), '#15803d')}
        ${line('Rebates', fmt(totalReb), '#2563eb')}
        ${line('Expenses', fmt(totalExp), '#dc2626')}
        ${line('<b>Net ' + (net >= 0 ? 'profit' : 'loss') + '</b>', fmt(net), net >= 0 ? '#15803d' : '#dc2626')}
        ${expenses.length ? section('Expenses') + (expenses as any[]).map(e2 => line(`${e2.description}${e2.vendor ? ' &middot; ' + e2.vendor : ''}${e2.date ? ' &middot; ' + e2.date : ''}`, fmt(e2.amount_cents), '#dc2626')).join('') : ''}
        ${hotels.length ? section('Hotel Rebates') + hotels.map(r2 => line(`${r2.hotel_name}${r2.room_nights ? ' &middot; ' + r2.room_nights + ' blocks' : ''}`, fmt(r2.total_rebate_cents), '#2563eb')).join('') : ''}
        ${vendors.length ? section('Other Vendor Rebates') + vendors.map(r2 => line(`${r2.hotel_name}${r2.notes ? ' &middot; ' + r2.notes : ''}`, fmt(r2.total_rebate_cents), '#2563eb')).join('') : ''}
      </table>
      <p style="font-size:10px;color:#8295ab;text-align:center;margin:18px 0 0;">Ultimate Hockey Tournaments &middot; generated ${new Date().toLocaleDateString('en-US')}</p>
    </div>
  </div></body></html>`;

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${c.env.RESEND_API}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Ultimate Hockey Tournaments <info@ultimatetournaments.com>',
      to: [to], subject: `P&L - ${ev.name}`, html,
    }),
  });
  return c.json({ success: r.ok, ...(r.ok ? {} : { error: 'Email send failed' }) });
});

// ==========================================
// REPORTS: Year-over-year comparison
// ==========================================
financialRoutes.get('/yoy', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;

  const data = await db.prepare(`
    SELECT substr(e.start_date, 1, 4) as year,
      COUNT(DISTINCT e.id) as event_count,
      SUM((SELECT COUNT(*) FROM event_registrations er2 WHERE er2.event_id = e.id AND er2.status = 'approved')) as team_count,
      SUM((SELECT COALESCE(SUM(MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)),0) FROM event_registrations er WHERE er.event_id = e.id AND er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment'))) as revenue_cents,
      COUNT(DISTINCT e.city || ',' || e.state) as city_count
    FROM events e
    WHERE e.status != 'cancelled'
    GROUP BY substr(e.start_date, 1, 4)
    ORDER BY year DESC
  `).all();

  // Expenses by year
  let expensesByYear: any[] = [];
  try {
    expensesByYear = (await db.prepare(`
      SELECT substr(e.start_date, 1, 4) as year,
        SUM(ee.amount_cents) as total_expenses_cents
      FROM event_expenses ee
      JOIN events e ON e.id = ee.event_id
      GROUP BY substr(e.start_date, 1, 4)
      ORDER BY year DESC
    `).all()).results;
  } catch (e) {}

  // Rebates by year
  let rebatesByYear: any[] = [];
  try {
    rebatesByYear = (await db.prepare(`
      SELECT substr(e.start_date, 1, 4) as year,
        SUM(hr.total_rebate_cents) as total_rebates_cents
      FROM hotel_rebates hr
      JOIN events e ON e.id = hr.event_id
      GROUP BY substr(e.start_date, 1, 4)
      ORDER BY year DESC
    `).all()).results;
  } catch (e) {}

  return c.json({
    success: true,
    data: {
      yearly: data.results,
      expensesByYear,
      rebatesByYear,
    },
  });
});

// ==========================================
// REPORTS: City breakdown
// ==========================================
financialRoutes.get('/by-city', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const { year } = c.req.query();

  let dateFilter = '';
  const params: string[] = [];
  if (year) {
    dateFilter = `AND e.start_date >= ? AND e.start_date < ?`;
    params.push(`${year}-01-01`, `${parseInt(year) + 1}-01-01`);
  }

  const data = await db.prepare(`
    SELECT e.city, e.state,
      COUNT(DISTINCT e.id) as event_count,
      SUM((SELECT COUNT(*) FROM event_registrations er2 WHERE er2.event_id = e.id AND er2.status = 'approved')) as team_count,
      SUM((SELECT COALESCE(SUM(MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)),0) FROM event_registrations er WHERE er.event_id = e.id AND er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment'))) as revenue_cents
    FROM events e
    WHERE e.status != 'cancelled' ${dateFilter}
    GROUP BY e.city, e.state
    ORDER BY revenue_cents DESC
  `).bind(...params).all();

  // Expenses by city
  let expensesByCity: any[] = [];
  try {
    expensesByCity = (await db.prepare(`
      SELECT e.city, e.state, ee.category,
        SUM(ee.amount_cents) as total_cents
      FROM event_expenses ee
      JOIN events e ON e.id = ee.event_id
      WHERE 1=1 ${dateFilter}
      GROUP BY e.city, e.state, ee.category
      ORDER BY total_cents DESC
    `).bind(...params).all()).results;
  } catch (e) {}

  // Rebates by city
  let rebatesByCity: any[] = [];
  try {
    rebatesByCity = (await db.prepare(`
      SELECT hr.city, hr.state, SUM(hr.total_rebate_cents) as total_rebates_cents,
        SUM(hr.room_nights) as total_room_nights
      FROM hotel_rebates hr
      JOIN events e ON e.id = hr.event_id
      WHERE 1=1 ${dateFilter}
      GROUP BY hr.city, hr.state
      ORDER BY total_rebates_cents DESC
    `).bind(...params).all()).results;
  } catch (e) {}

  return c.json({
    success: true,
    data: {
      cities: data.results,
      expensesByCity,
      rebatesByCity,
    },
  });
});

// Lightweight expected-revenue figure for the admin overview dashboard
financialRoutes.get('/outstanding', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const row = await c.env.DB.prepare(OWED_SQL).first<any>();
  // Same owed formula split by whether the event has been played, so the
  // dashboard can fold owed money into its completed/upcoming buckets
  const OWED_EXPR = `MAX(0,
    COALESCE(NULLIF(ed.price_cents, 0), er.payment_amount_cents, 0)
    - COALESCE(er.discount_cents, 0)
    - MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)
  )`;
  const split = await c.env.DB.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN date(COALESCE(e.end_date, e.start_date)) < date('now') THEN ${OWED_EXPR} ELSE 0 END), 0) as completed_owed_cents,
      COALESCE(SUM(CASE WHEN date(COALESCE(e.end_date, e.start_date)) >= date('now') THEN ${OWED_EXPR} ELSE 0 END), 0) as upcoming_owed_cents
    FROM event_registrations er
    JOIN events e ON e.id = er.event_id
    LEFT JOIN event_divisions ed ON ed.id = er.event_division_id
    WHERE er.status = 'approved' AND er.payment_status NOT IN ('comp', 'paid')
      AND e.status NOT IN ('cancelled', 'draft')
  `).first<any>();
  return c.json({ success: true, data: {
    owed_cents: row?.owed_cents || 0,
    owing_teams: row?.owing_teams || 0,
    completed_owed_cents: split?.completed_owed_cents || 0,
    upcoming_owed_cents: split?.upcoming_owed_cents || 0,
  } });
});

// The teams behind that number: who owes, how much, for which event — same
// formula as OWED_SQL, one row per registration still carrying a balance
financialRoutes.get('/outstanding/detail', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const restricted = await isDataRestricted(c);
  const OWED_EXPR = `MAX(0,
    COALESCE(NULLIF(ed.price_cents, 0), er.payment_amount_cents, 0)
    - COALESCE(er.discount_cents, 0)
    - MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)
  )`;
  const rows = await c.env.DB.prepare(`
    SELECT er.id, er.team_name, e.id as event_id, e.name as event_name, e.start_date,
      ed.age_group, ed.division_level, er.payment_status,
      COALESCE(NULLIF(ed.price_cents, 0), er.payment_amount_cents, 0) as price_cents,
      COALESCE(er.discount_cents, 0) as discount_cents,
      MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END) as paid_cents,
      ${OWED_EXPR} as owed_cents,
      LOWER(COALESCE(NULLIF(er.email1, ''), er.coach_email)) as email, er.phone
    FROM event_registrations er
    JOIN events e ON e.id = er.event_id
    LEFT JOIN event_divisions ed ON ed.id = er.event_division_id
    WHERE er.status = 'approved' AND er.payment_status NOT IN ('comp', 'paid')
      AND e.status NOT IN ('cancelled', 'draft')
      AND ${OWED_EXPR} > 0
    ORDER BY e.start_date ASC, er.team_name ASC
  `).all<any>();
  // Reminder history rides along so the list can show who was already nudged
  let reminders: Record<string, any[]> = {};
  try {
    const rem = (await c.env.DB.prepare(
      'SELECT registration_id, email, sent_at FROM payment_reminders ORDER BY sent_at DESC'
    ).all<any>()).results || [];
    for (const r of rem) (reminders[r.registration_id] = reminders[r.registration_id] || []).push({ email: restricted ? null : r.email, sent_at: r.sent_at });
  } catch {} // table appears on first send
  const data = (rows.results || []).map((r: any) => ({
    ...(restricted ? { ...r, email: null, phone: null } : r),
    reminders: reminders[r.id] || [],
  }));
  return c.json({ success: true, data });
});

// Remind every owing team on one event in one tap. Same email as the single
// reminder; teams nudged in the last 3 days are skipped so staff can't
// accidentally double-send.
financialRoutes.post('/outstanding/remind-event/:eventId', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const eventId = c.req.param('eventId');
  const user = (c as any).get('user');
  if (await isDataRestricted(c)) return c.json({ success: false, error: 'Not available for this account' }, 403);

  const OWED_EXPR = `MAX(0,
    COALESCE(NULLIF(ed.price_cents, 0), er.payment_amount_cents, 0)
    - COALESCE(er.discount_cents, 0)
    - MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)
  )`;
  const rows = ((await db.prepare(`
    SELECT er.id, er.team_name, e.name as event_name, e.start_date,
      LOWER(COALESCE(NULLIF(er.email1, ''), er.coach_email)) as email,
      ${OWED_EXPR} as owed_cents
    FROM event_registrations er
    JOIN events e ON e.id = er.event_id
    LEFT JOIN event_divisions ed ON ed.id = er.event_division_id
    WHERE er.event_id = ? AND er.status = 'approved' AND er.payment_status NOT IN ('comp', 'paid')
      AND ${OWED_EXPR} > 0
  `).bind(eventId).all<any>()).results || []);
  if (rows.length === 0) return c.json({ success: false, error: 'No owing teams on this event' }, 400);

  await db.prepare(`CREATE TABLE IF NOT EXISTS payment_reminders (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    registration_id TEXT NOT NULL, event_id TEXT, email TEXT,
    amount_cents INTEGER, sent_by TEXT, sent_at TEXT DEFAULT (datetime('now'))
  )`).run();
  const recent = new Set((((await db.prepare(
    `SELECT DISTINCT registration_id FROM payment_reminders WHERE sent_at >= datetime('now', '-3 days')`
  ).all<any>()).results) || []).map((r: any) => r.registration_id));

  const noEmail = rows.filter((r: any) => !r.email);
  const skippedRecent = rows.filter((r: any) => r.email && recent.has(r.id));
  const toSend = rows.filter((r: any) => r.email && !recent.has(r.id));

  const fmtOwed = (cents: number) => `$${(cents / 100).toLocaleString(undefined, { maximumFractionDigits: 2 }).replace(/\.00$/, '')}`;
  const buildHtml = (r: any) => {
    const owed = fmtOwed(r.owed_cents);
    const dates = r.start_date ? new Date(r.start_date.slice(0, 10) + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) : '';
    return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f5f7fa;">
  <div style="max-width:560px;margin:0 auto;padding:32px 20px;font-family:Arial,Helvetica,sans-serif;">
    <div style="text-align:center;margin-bottom:22px;">
      <img src="https://uht.chad-157.workers.dev/api/assets/brand/uht-logo.png" alt="Ultimate Hockey Tournaments" width="160" style="max-width:55%;height:auto;" />
    </div>
    <div style="background:#ffffff;border:1px solid #e3e9f0;border-radius:14px;padding:28px 24px;color:#1d1d1f;font-size:14px;line-height:1.65;">
      <h2 style="margin:0 0 14px;color:#003e79;font-size:19px;">Payment Reminder</h2>
      <p style="margin:0 0 14px;">Hi ${r.team_name},</p>
      <p style="margin:0 0 14px;">This is a friendly reminder that your registration for <b>${r.event_name}</b>${dates ? ` (starting ${dates})` : ''} has a remaining balance of <b style="color:#003e79;">${owed}</b>.</p>
      <div style="text-align:center;margin:22px 0;">
        <a href="https://ultimatetournaments.com/pay?reg=${r.id}" style="display:inline-block;background:#003e79;color:#ffffff;text-decoration:none;font-weight:bold;padding:13px 34px;border-radius:10px;font-size:15px;">Pay Balance Online</a>
      </div>
      <p style="margin:0 0 6px;color:#6e6e73;font-size:13px;">If you have already mailed a check or have questions about your balance, just reply to this email and we will get you squared away.</p>
    </div>
    <p style="text-align:center;color:#9aa4b0;font-size:11px;margin-top:18px;">Ultimate Hockey Tournaments</p>
  </div></body></html>`;
  };

  // Resend batch endpoint: up to 100 emails per call, one subrequest per chunk
  let sent = 0;
  for (let i = 0; i < toSend.length; i += 100) {
    const chunk = toSend.slice(i, i + 100);
    const resp = await fetch('https://api.resend.com/emails/batch', {
      method: 'POST',
      headers: { Authorization: `Bearer ${(c.env as any).RESEND_API}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(chunk.map((r: any) => ({
        from: 'Ultimate Tournaments <registration@ultimatetournaments.com>',
        to: [r.email],
        reply_to: 'johnny@ultimatetournaments.com',
        subject: `Payment reminder - ${r.event_name} - ${fmtOwed(r.owed_cents)} due`,
        html: buildHtml(r),
      }))),
    });
    if (!resp.ok) break;
    sent += chunk.length;
    const values = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const binds = chunk.flatMap((r: any) => [r.id, eventId, r.email, r.owed_cents, user?.id || null]);
    await db.prepare(`INSERT INTO payment_reminders (registration_id, event_id, email, amount_cents, sent_by) VALUES ${values}`)
      .bind(...binds).run();
  }

  return c.json({
    success: sent > 0 || toSend.length === 0,
    data: { sent, skipped_recent: skippedRecent.length, no_email: noEmail.length, eligible: toSend.length },
  });
});

// One-tap payment reminder from the Teams That Owe list. Operational email
// (not marketing): amount due + pay link, logged to payment_reminders.
financialRoutes.post('/outstanding/remind/:regId', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const regId = c.req.param('regId');
  const user = (c as any).get('user');
  if (await isDataRestricted(c)) return c.json({ success: false, error: 'Not available for this account' }, 403);

  const r = await db.prepare(`
    SELECT er.id, er.team_name, e.name as event_name, e.start_date, e.end_date,
      LOWER(COALESCE(NULLIF(er.email1, ''), er.coach_email)) as email,
      MAX(0,
        COALESCE(NULLIF(ed.price_cents, 0), er.payment_amount_cents, 0)
        - COALESCE(er.discount_cents, 0)
        - MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)
      ) as owed_cents
    FROM event_registrations er
    JOIN events e ON e.id = er.event_id
    LEFT JOIN event_divisions ed ON ed.id = er.event_division_id
    WHERE er.id = ? AND er.status = 'approved'
  `).bind(regId).first<any>();
  if (!r) return c.json({ success: false, error: 'Registration not found' }, 404);
  if (!r.email) return c.json({ success: false, error: 'No contact email on this registration' }, 400);
  if (!r.owed_cents || r.owed_cents <= 0) return c.json({ success: false, error: 'This team has no balance due' }, 400);

  const owed = `$${(r.owed_cents / 100).toLocaleString(undefined, { maximumFractionDigits: 2 }).replace(/\.00$/, '')}`;
  const payUrl = `https://ultimatetournaments.com/pay?reg=${r.id}`;
  const dates = r.start_date ? new Date(r.start_date.slice(0, 10) + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) : '';
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f5f7fa;">
  <div style="max-width:560px;margin:0 auto;padding:32px 20px;font-family:Arial,Helvetica,sans-serif;">
    <div style="text-align:center;margin-bottom:22px;">
      <img src="https://uht.chad-157.workers.dev/api/assets/brand/uht-logo.png" alt="Ultimate Hockey Tournaments" width="160" style="max-width:55%;height:auto;" />
    </div>
    <div style="background:#ffffff;border:1px solid #e3e9f0;border-radius:14px;padding:28px 24px;color:#1d1d1f;font-size:14px;line-height:1.65;">
      <h2 style="margin:0 0 14px;color:#003e79;font-size:19px;">Payment Reminder</h2>
      <p style="margin:0 0 14px;">Hi ${r.team_name},</p>
      <p style="margin:0 0 14px;">This is a friendly reminder that your registration for <b>${r.event_name}</b>${dates ? ` (starting ${dates})` : ''} has a remaining balance of <b style="color:#003e79;">${owed}</b>.</p>
      <div style="text-align:center;margin:22px 0;">
        <a href="${payUrl}" style="display:inline-block;background:#003e79;color:#ffffff;text-decoration:none;font-weight:bold;padding:13px 34px;border-radius:10px;font-size:15px;">Pay Balance Online</a>
      </div>
      <p style="margin:0 0 6px;color:#6e6e73;font-size:13px;">If you have already mailed a check or have questions about your balance, just reply to this email and we will get you squared away.</p>
    </div>
    <p style="text-align:center;color:#9aa4b0;font-size:11px;margin-top:18px;">Ultimate Hockey Tournaments</p>
  </div></body></html>`;

  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${(c.env as any).RESEND_API}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Ultimate Tournaments <registration@ultimatetournaments.com>',
      to: [r.email],
      reply_to: 'johnny@ultimatetournaments.com',
      subject: `Payment reminder - ${r.event_name} - ${owed} due`,
      html,
    }),
  });
  if (!resp.ok) return c.json({ success: false, error: 'Email send failed - try again' }, 502);

  await db.prepare(`CREATE TABLE IF NOT EXISTS payment_reminders (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    registration_id TEXT NOT NULL,
    event_id TEXT,
    email TEXT,
    amount_cents INTEGER,
    sent_by TEXT,
    sent_at TEXT DEFAULT (datetime('now'))
  )`).run();
  await db.prepare('INSERT INTO payment_reminders (registration_id, email, amount_cents, sent_by) VALUES (?, ?, ?, ?)')
    .bind(r.id, r.email, r.owed_cents, user?.id || null).run();

  return c.json({ success: true, data: { email: r.email, amount_cents: r.owed_cents, sent_at: new Date().toISOString().slice(0, 19).replace('T', ' ') } });
});

// Payment-method breakdown for the admin overview: Stripe card money from
// both registration tables + the manual payments ledger grouped by method
financialRoutes.get('/payment-methods', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const db = c.env.DB;
  const [manual, card] = await Promise.all([
    db.prepare(`
      SELECT LOWER(COALESCE(method, 'other')) AS method, COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total_cents
      FROM registration_payments GROUP BY LOWER(COALESCE(method, 'other'))
    `).all<any>(),
    db.prepare(`
      SELECT
        (SELECT COALESCE(SUM(card_paid_cents), 0) FROM event_registrations WHERE status NOT IN ('denied','rejected','withdrawn')) +
        (SELECT COALESCE(SUM(card_paid_cents), 0) FROM registrations WHERE status NOT IN ('rejected','withdrawn')) AS total_cents,
        (SELECT COUNT(*) FROM event_registrations WHERE COALESCE(card_paid_cents, 0) > 0) +
        (SELECT COUNT(*) FROM registrations WHERE COALESCE(card_paid_cents, 0) > 0) AS n
    `).first<any>(),
  ]);
  const methods = [
    { method: 'card', label: 'Credit Card (Stripe)', n: card?.n || 0, total_cents: card?.total_cents || 0 },
    ...(manual.results || []).map((r: any) => ({
      method: r.method,
      label: r.method === 'check' ? 'Check' : r.method.charAt(0).toUpperCase() + r.method.slice(1),
      n: r.n, total_cents: r.total_cents,
    })),
  ].sort((a, b) => b.total_cents - a.total_cents);
  return c.json({ success: true, data: methods });
});

// ==========================================
// BUDGET / FORECAST / ACTUAL
// Free-form line items per event (e.g. "Travel teams 40 x $1,795" vs
// "Local teams 30 x $1,495"). Each row can carry qty x rate for budget and
// forecast; forecast falls back to budget when blank. Rows optionally link to
// a category so actuals (computed live from registrations, event_expenses and
// hotel_rebates — never stored) line up against them.
// ==========================================
const BUDGET_ACTUAL_CATEGORIES = ['registration_revenue', 'hotel_rebates', 'rink_rental', 'referees', 'trophies', 'hotel_costs', 'marketing', 'travel', 'supplies', 'insurance', 'staff', 'other'] as const;

// The registration-revenue SUM used by the P&L dashboard — kept identical so
// Budget "actual" always matches the Financials pages to the cent
const REG_REVENUE_SUM = `COALESCE(SUM(MAX(COALESCE(er.amount_paid_cents,0), COALESCE(er.card_paid_cents,0), CASE WHEN er.payment_status IN ('paid','partial') THEN COALESCE(er.payment_amount_cents,0) ELSE 0 END)),0)`;

async function ensureBudgetTable(db: any) {
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS event_budget_items (
      id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      event_id TEXT NOT NULL REFERENCES events(id),
      item_type TEXT NOT NULL CHECK(item_type IN ('revenue','expense')),
      label TEXT NOT NULL,
      category TEXT,
      budget_qty REAL,
      budget_rate_cents INTEGER,
      budget_cents INTEGER NOT NULL DEFAULT 0,
      forecast_qty REAL,
      forecast_rate_cents INTEGER,
      forecast_cents INTEGER,
      notes TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    )`).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_event_budget_items_event ON event_budget_items(event_id)').run();
  } catch (e) { /* exists */ }
}

// Starter rows for an event with no saved budget yet (returned, not saved)
const BUDGET_TEMPLATE = [
  { item_type: 'revenue', label: 'Travel teams', category: 'registration_revenue' },
  { item_type: 'revenue', label: 'Local teams', category: 'registration_revenue' },
  { item_type: 'revenue', label: 'Hotel rebates', category: 'hotel_rebates' },
  { item_type: 'expense', label: 'Rink rental', category: 'rink_rental' },
  { item_type: 'expense', label: 'Referees', category: 'referees' },
  { item_type: 'expense', label: 'Trophies / Awards', category: 'trophies' },
  { item_type: 'expense', label: 'Hotel costs', category: 'hotel_costs' },
  { item_type: 'expense', label: 'Marketing', category: 'marketing' },
  { item_type: 'expense', label: 'Travel', category: 'travel' },
  { item_type: 'expense', label: 'Supplies', category: 'supplies' },
  { item_type: 'expense', label: 'Insurance', category: 'insurance' },
  { item_type: 'expense', label: 'Staff', category: 'staff' },
  { item_type: 'expense', label: 'Other', category: 'other' },
];

const STATE_CODES: Record<string, string> = {
  ALABAMA: 'AL', ALASKA: 'AK', ARIZONA: 'AZ', ARKANSAS: 'AR', CALIFORNIA: 'CA', COLORADO: 'CO',
  CONNECTICUT: 'CT', DELAWARE: 'DE', FLORIDA: 'FL', GEORGIA: 'GA', HAWAII: 'HI', IDAHO: 'ID',
  ILLINOIS: 'IL', INDIANA: 'IN', IOWA: 'IA', KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA',
  MAINE: 'ME', MARYLAND: 'MD', MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN',
  MISSISSIPPI: 'MS', MISSOURI: 'MO', MONTANA: 'MT', NEBRASKA: 'NE', NEVADA: 'NV',
  'NEW HAMPSHIRE': 'NH', 'NEW JERSEY': 'NJ', 'NEW MEXICO': 'NM', 'NEW YORK': 'NY',
  'NORTH CAROLINA': 'NC', 'NORTH DAKOTA': 'ND', OHIO: 'OH', OKLAHOMA: 'OK', OREGON: 'OR',
  PENNSYLVANIA: 'PA', 'RHODE ISLAND': 'RI', 'SOUTH CAROLINA': 'SC', 'SOUTH DAKOTA': 'SD',
  TENNESSEE: 'TN', TEXAS: 'TX', UTAH: 'UT', VERMONT: 'VT', VIRGINIA: 'VA', WASHINGTON: 'WA',
  'WEST VIRGINIA': 'WV', WISCONSIN: 'WI', WYOMING: 'WY', 'DISTRICT OF COLUMBIA': 'DC',
};
// "Michigan" / "MI" / " mi " all become "MI"; unknown text returns '' (no verdict)
function normState(v: any): string {
  const u = String(v || '').trim().toUpperCase();
  if (!u) return '';
  if (u.length === 2 && Object.values(STATE_CODES).includes(u)) return u;
  return STATE_CODES[u] || '';
}

async function eventActuals(db: any, eventId: string | undefined): Promise<Record<string, number>> {
  const actuals: Record<string, number> = {};
  const rev = await db.prepare(`
    SELECT ${REG_REVENUE_SUM} as revenue_cents
    FROM event_registrations er
    WHERE er.event_id = ? AND er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment')
  `).bind(eventId).first();
  actuals.registration_revenue = rev?.revenue_cents || 0;
  try {
    const reb = await db.prepare('SELECT COALESCE(SUM(total_rebate_cents),0) as t FROM hotel_rebates WHERE event_id = ?').bind(eventId).first();
    actuals.hotel_rebates = reb?.t || 0;
  } catch (e) { actuals.hotel_rebates = 0; }
  try {
    const exp = await db.prepare('SELECT category, COALESCE(SUM(amount_cents),0) as t FROM event_expenses WHERE event_id = ? GROUP BY category').bind(eventId).all();
    for (const r of exp.results || []) actuals[r.category] = r.t;
  } catch (e) { /* table may not exist yet */ }
  for (const cat of BUDGET_ACTUAL_CATEGORIES) if (actuals[cat] === undefined) actuals[cat] = 0;
  return actuals;
}

// Full budget grid for one event
financialRoutes.get('/budget/:eventId', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const eventId = c.req.param('eventId');
  await ensureBudgetTable(db);

  const event = await db.prepare('SELECT id, name, city, state, start_date, end_date, season, status FROM events WHERE id = ?').bind(eventId).first();
  if (!event) return c.json({ error: 'Event not found' }, 404);

  const saved = await db.prepare('SELECT * FROM event_budget_items WHERE event_id = ? ORDER BY sort_order, label').bind(eventId).all<any>();
  const items = (saved.results && saved.results.length > 0)
    ? saved.results
    : BUDGET_TEMPLATE.map((t, i) => ({
        id: null, event_id: eventId, ...t,
        budget_qty: null, budget_rate_cents: null, budget_cents: 0,
        forecast_qty: null, forecast_rate_cents: null, forecast_cents: null,
        notes: null, sort_order: i,
      }));

  const actuals = await eventActuals(db, eventId);
  // Approved team split hint: travel = needs a hotel, or its team's state
  // differs from the event's; everything else counts as local. events.state
  // holds full names ("Michigan") while teams.state holds codes ("MI"), so
  // normalize both sides before comparing.
  let teamSplit: any = null;
  try {
    const splitRows = await db.prepare(`
      SELECT COALESCE(er.needs_hotel, 0) as needs_hotel, COALESCE(t.state, '') as team_state, COALESCE(e.state, '') as event_state
      FROM event_registrations er
      JOIN events e ON e.id = er.event_id
      LEFT JOIN teams t ON t.id = er.team_id
      WHERE er.event_id = ? AND er.status = 'approved'
    `).bind(eventId).all();
    const rows2 = splitRows.results || [];
    let travel = 0;
    for (const r of rows2 as any[]) {
      const ts = normState(r.team_state), es = normState(r.event_state);
      if (r.needs_hotel === 1 || (ts && es && ts !== es)) travel++;
    }
    teamSplit = { approved_teams: rows2.length, travel_teams: travel, local_teams: rows2.length - travel };
  } catch (e) { /* schema drift - split is only a hint */ }

  return c.json({ success: true, data: { event, items, actuals, teamSplit } });
});

// Replace the budget grid for one event (full-grid save from the editor)
financialRoutes.put('/budget/:eventId', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  const eventId = c.req.param('eventId');
  await ensureBudgetTable(db);

  const event = await db.prepare('SELECT id FROM events WHERE id = ?').bind(eventId).first();
  if (!event) return c.json({ error: 'Event not found' }, 404);

  const body = await c.req.json() as { items?: any[] };
  const items = (body.items || []).filter(i =>
    (i.item_type === 'revenue' || i.item_type === 'expense') && String(i.label || '').trim().length > 0
  );

  await db.prepare('DELETE FROM event_budget_items WHERE event_id = ?').bind(eventId).run();
  let order = 0;
  for (const i of items) {
    const num = (v: any) => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? null : Number(v);
    const budgetQty = num(i.budget_qty), budgetRate = num(i.budget_rate_cents);
    const forecastQty = num(i.forecast_qty), forecastRate = num(i.forecast_rate_cents);
    // qty x rate wins when both present; otherwise the direct amount
    const budgetCents = (budgetQty !== null && budgetRate !== null) ? Math.round(budgetQty * budgetRate) : Math.round(num(i.budget_cents) || 0);
    const forecastCents = (forecastQty !== null && forecastRate !== null) ? Math.round(forecastQty * forecastRate)
      : (num(i.forecast_cents) === null ? null : Math.round(num(i.forecast_cents)!));
    await db.prepare(`
      INSERT INTO event_budget_items (event_id, item_type, label, category, budget_qty, budget_rate_cents, budget_cents, forecast_qty, forecast_rate_cents, forecast_cents, notes, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      eventId, i.item_type, String(i.label).trim(),
      BUDGET_ACTUAL_CATEGORIES.includes(i.category ?? '') ? i.category : null,
      budgetQty, budgetRate, budgetCents,
      forecastQty, forecastRate, forecastCents,
      i.notes || null, order++,
    ).run();
  }

  return c.json({ success: true, data: { saved: items.length } });
});

// Company-wide overview: every event with budget/forecast/actual totals,
// plus the whole-company rollup. Optional ?year= / ?season= filters.
financialRoutes.get('/budget-overview', authMiddleware, requireRole('admin'), async (c) => {
  const db = c.env.DB;
  await ensureBudgetTable(db);
  const { year, season } = c.req.query();

  let dateFilter = '';
  const params: string[] = [];
  if (year) {
    dateFilter += ' AND e.start_date >= ? AND e.start_date < ?';
    params.push(`${year}-01-01`, `${parseInt(year) + 1}-01-01`);
  }
  if (season) {
    dateFilter += ' AND e.season = ?';
    params.push(season);
  }

  const events = await db.prepare(`
    SELECT e.id, e.name, e.city, e.state, e.start_date, e.end_date, e.season,
      (SELECT COUNT(*) FROM event_registrations er2 WHERE er2.event_id = e.id AND er2.status = 'approved') as team_count,
      (SELECT ${REG_REVENUE_SUM} FROM event_registrations er WHERE er.event_id = e.id AND er.status NOT IN ('withdrawn','denied','rejected','awaiting_payment')) as actual_reg_revenue_cents
    FROM events e
    WHERE e.status != 'cancelled' ${dateFilter}
    ORDER BY e.start_date DESC
  `).bind(...params).all<any>();

  // Expenses + rebates + saved budget items for all events, one pass each
  const expByEvent: Record<string, number> = {};
  try {
    const exp = await db.prepare('SELECT event_id, COALESCE(SUM(amount_cents),0) as t FROM event_expenses GROUP BY event_id').all<any>();
    for (const r of exp.results || []) expByEvent[r.event_id] = r.t;
  } catch (e) {}
  const rebByEvent: Record<string, number> = {};
  try {
    const reb = await db.prepare('SELECT event_id, COALESCE(SUM(total_rebate_cents),0) as t FROM hotel_rebates GROUP BY event_id').all<any>();
    for (const r of reb.results || []) rebByEvent[r.event_id] = r.t;
  } catch (e) {}
  const budgets = await db.prepare('SELECT event_id, item_type, budget_cents, forecast_cents FROM event_budget_items').all<any>();
  const budByEvent: Record<string, { budget_rev: number; budget_exp: number; forecast_rev: number; forecast_exp: number; has_budget: boolean }> = {};
  for (const r of budgets.results || []) {
    const b = budByEvent[r.event_id] || (budByEvent[r.event_id] = { budget_rev: 0, budget_exp: 0, forecast_rev: 0, forecast_exp: 0, has_budget: false });
    const fc = r.forecast_cents ?? r.budget_cents; // forecast falls back to budget
    if (r.item_type === 'revenue') { b.budget_rev += r.budget_cents; b.forecast_rev += fc; }
    else { b.budget_exp += r.budget_cents; b.forecast_exp += fc; }
    b.has_budget = true;
  }

  const rows = (events.results || []).map((e: any) => {
    const b = budByEvent[e.id] || { budget_rev: 0, budget_exp: 0, forecast_rev: 0, forecast_exp: 0, has_budget: false };
    const actualRev = (e.actual_reg_revenue_cents || 0) + (rebByEvent[e.id] || 0);
    const actualExp = expByEvent[e.id] || 0;
    return {
      id: e.id, name: e.name, city: e.city, state: e.state,
      start_date: e.start_date, end_date: e.end_date, season: e.season, team_count: e.team_count,
      has_budget: b.has_budget,
      budget: { revenue_cents: b.budget_rev, expense_cents: b.budget_exp, net_cents: b.budget_rev - b.budget_exp },
      forecast: { revenue_cents: b.forecast_rev, expense_cents: b.forecast_exp, net_cents: b.forecast_rev - b.forecast_exp },
      actual: { revenue_cents: actualRev, expense_cents: actualExp, net_cents: actualRev - actualExp },
    };
  });

  const company = rows.reduce((acc: any, r: any) => {
    for (const k of ['budget', 'forecast', 'actual'] as const) {
      acc[k].revenue_cents += r[k].revenue_cents;
      acc[k].expense_cents += r[k].expense_cents;
      acc[k].net_cents += r[k].net_cents;
    }
    return acc;
  }, {
    budget: { revenue_cents: 0, expense_cents: 0, net_cents: 0 },
    forecast: { revenue_cents: 0, expense_cents: 0, net_cents: 0 },
    actual: { revenue_cents: 0, expense_cents: 0, net_cents: 0 },
  });

  const seasons = await db.prepare('SELECT DISTINCT season FROM events WHERE season IS NOT NULL ORDER BY season DESC').all<any>();
  const years = await db.prepare(`SELECT DISTINCT substr(start_date, 1, 4) as year FROM events ORDER BY year DESC`).all<any>();

  return c.json({
    success: true,
    data: {
      events: rows,
      company,
      filters: { seasons: (seasons.results || []).map((s: any) => s.season), years: (years.results || []).map((y: any) => y.year) },
    },
  });
});
