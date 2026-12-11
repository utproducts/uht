import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import type { Env } from '../types';
import { authMiddleware, requireRole } from '../middleware/auth';

export const iceBookingRoutes = new Hono<{ Bindings: Env }>();

// ==========================================
// PUBLIC ENDPOINTS
// ==========================================

// Get available ice slots (calendar view)
iceBookingRoutes.get('/slots', async (c) => {
  const db = c.env.DB;
  const { venue_id, start_date, end_date, status } = c.req.query();

  let query = `
    SELECT is2.*, v.name as venue_name, vr.name as rink_name
    FROM ice_slots is2
    LEFT JOIN venues v ON v.id = is2.venue_id
    LEFT JOIN venue_rinks vr ON vr.id = is2.rink_id
    WHERE is2.date >= date('now', '-1 day')
  `;
  const params: string[] = [];

  if (venue_id) { query += ' AND is2.venue_id = ?'; params.push(venue_id); }
  if (start_date) { query += ' AND is2.date >= ?'; params.push(start_date); }
  if (end_date) { query += ' AND is2.date <= ?'; params.push(end_date); }
  if (status && status !== 'all') { query += ' AND is2.status = ?'; params.push(status); }
  else if (!status) { query += " AND is2.status = 'available'"; }

  query += ' ORDER BY is2.date ASC, is2.start_time ASC';
  const result = await db.prepare(query).bind(...params).all();

  return c.json({ success: true, data: result.results });
});

// Get slot counts by date (for calendar highlighting)
iceBookingRoutes.get('/slots/counts', async (c) => {
  const db = c.env.DB;
  const { start_date, end_date } = c.req.query();

  let query = `
    SELECT date,
      COUNT(*) as total_count,
      SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) as available_count
    FROM ice_slots
    WHERE date >= date('now', '-1 day')
  `;
  const params: string[] = [];

  if (start_date) { query += ' AND date >= ?'; params.push(start_date); }
  if (end_date) { query += ' AND date <= ?'; params.push(end_date); }

  query += ' GROUP BY date ORDER BY date ASC';
  const result = await db.prepare(query).bind(...params).all();

  return c.json({ success: true, data: result.results });
});

// Initiate a booking -> creates Stripe Checkout Session
const bookSlotSchema = z.object({
  slotId: z.string(),
  name: z.string().min(1),
  email: z.string().email(),
  phone: z.string().min(1),
  // The form sends "notes"; older clients sent "reason" - accept either
  reason: z.string().optional(),
  notes: z.string().optional(),
  payLater: z.boolean().optional(),
});

iceBookingRoutes.post('/book', zValidator('json', bookSlotSchema), async (c) => {
  const data = c.req.valid('json');
  const db = c.env.DB;

  // Check slot is still available
  const slot = await db.prepare(
    "SELECT * FROM ice_slots WHERE id = ? AND status = 'available'"
  ).bind(data.slotId).first<any>();

  if (!slot) {
    return c.json({ success: false, error: 'This time slot is no longer available' }, 409);
  }

  // Pay later: the slot books immediately with no Stripe checkout. The
  // confirmation email carries a standing pay link (also on the admin page),
  // and payment is collected online later or at the rink. The atomic claim
  // on status='available' is the race guard against a simultaneous card
  // booking of the same slot.
  if (data.payLater) {
    const claim = await db.prepare(`
      UPDATE ice_slots SET status = 'booked', pay_later = 1, booked_by_name = ?, booked_by_email = ?,
      booked_by_phone = ?, notes = ?, updated_at = datetime('now') WHERE id = ? AND status = 'available'
    `).bind(data.name, data.email, data.phone, (data.reason || data.notes || null), data.slotId).run();
    if ((claim.meta?.changes || 0) === 0) {
      return c.json({ success: false, error: 'This time slot is no longer available' }, 409);
    }

    const existing = await db.prepare('SELECT id FROM contacts WHERE email = ?').bind(data.email.toLowerCase()).first();
    if (!existing) {
      await db.prepare(`
        INSERT INTO contacts (id, email, phone, first_name, source, tags)
        VALUES (?, ?, ?, ?, 'ice_booking', '["ice_booking"]')
      `).bind(crypto.randomUUID().replace(/-/g, ''), data.email.toLowerCase(), data.phone, data.name).run();
    }

    const booked = await db.prepare(`
      SELECT is2.*, v.name as venue_name, vr.name as rink_name
      FROM ice_slots is2
      LEFT JOIN venues v ON v.id = is2.venue_id
      LEFT JOIN venue_rinks vr ON vr.id = is2.rink_id
      WHERE is2.id = ?
    `).bind(data.slotId).first<any>();
    const { sendIceBookingEmails } = await import('../lib/ice-settle-sweep');
    await sendIceBookingEmails(c.env, db, booked).catch(() => {});

    return c.json({ success: true, data: { payLater: true, slotId: data.slotId } });
  }

  // Hold the slot and store booker info
  await db.prepare(`
    UPDATE ice_slots SET status = 'held', booked_by_name = ?, booked_by_email = ?,
    booked_by_phone = ?, notes = ?, updated_at = datetime('now') WHERE id = ?
  `).bind(data.name, data.email, data.phone, (data.reason || data.notes || null), data.slotId).run();

  // Create Stripe Checkout Session
  const priceInCents = slot.price_cents;
  const origin = c.req.header('origin') || 'https://ultimatetournaments.com';

  const stripeResponse = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${c.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      'mode': 'payment',
      'success_url': `${origin}/book-ice/confirmation?session_id={CHECKOUT_SESSION_ID}&slot_id=${data.slotId}`,
      'cancel_url': `${origin}/book-ice?cancelled=true`,
      'customer_email': data.email,
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': String(priceInCents),
      'line_items[0][price_data][product_data][name]': `Ice Time - Rosemont Outdoor Rink`,
      'line_items[0][price_data][product_data][description]': `${slot.date} | ${slot.start_time} - ${slot.end_time} (1 hour)`,
      'line_items[0][quantity]': '1',
      'metadata[slot_id]': data.slotId,
      'metadata[booker_name]': data.name,
      'metadata[booker_phone]': data.phone,
      'metadata[reason]': data.reason || data.notes || '',
      'payment_intent_data[metadata][slot_id]': data.slotId,
    }).toString(),
  });

  const session = await stripeResponse.json() as any;

  if (!stripeResponse.ok) {
    // Release the hold if Stripe fails
    await db.prepare(
      "UPDATE ice_slots SET status = 'available', updated_at = datetime('now') WHERE id = ?"
    ).bind(data.slotId).run();
    return c.json({ success: false, error: 'Payment setup failed. Please try again.' }, 500);
  }

  // Store the Stripe session ID on the slot
  await db.prepare(
    "UPDATE ice_slots SET stripe_payment_intent_id = ?, updated_at = datetime('now') WHERE id = ?"
  ).bind(session.id, data.slotId).run();

  // Create/update contact record
  const existingContact = await db.prepare(
    'SELECT id FROM contacts WHERE email = ?'
  ).bind(data.email.toLowerCase()).first();

  if (!existingContact) {
    await db.prepare(`
      INSERT INTO contacts (id, email, phone, first_name, source, tags)
      VALUES (?, ?, ?, ?, 'ice_booking', '["ice_booking"]')
    `).bind(
      crypto.randomUUID().replace(/-/g, ''),
      data.email.toLowerCase(), data.phone, data.name
    ).run();
  }

  return c.json({
    success: true,
    data: {
      checkoutUrl: session.url,
      sessionId: session.id,
      slotId: data.slotId,
    },
  });
});

// Standing pay link for a pay-later booking: creates a fresh checkout
// session and sends the customer straight to it. Lives in the confirmation
// email and on the admin bookings list. Safe to click twice - once paid it
// just shows the confirmation page.
iceBookingRoutes.get('/pay/:slotId', async (c) => {
  const slotId = c.req.param('slotId');
  const db = c.env.DB;
  const slot = await db.prepare('SELECT * FROM ice_slots WHERE id = ?').bind(slotId).first<any>();
  if (!slot || slot.status !== 'booked' || !slot.pay_later) {
    return c.text('This payment link is not valid. Email info@ultimatetournaments.com if you believe this is a mistake.', 404);
  }
  if (slot.paid_at) {
    return c.redirect(`https://ultimatetournaments.com/book-ice/confirmation/?slot_id=${slotId}`, 302);
  }

  const stripeResponse = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${c.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      'mode': 'payment',
      'success_url': `https://ultimatetournaments.com/book-ice/confirmation/?session_id={CHECKOUT_SESSION_ID}&slot_id=${slotId}`,
      'cancel_url': `https://ultimatetournaments.com/book-ice/confirmation/?slot_id=${slotId}`,
      'customer_email': slot.booked_by_email || '',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': String(slot.price_cents),
      'line_items[0][price_data][product_data][name]': 'Ice Time - Rosemont Outdoor Rink',
      'line_items[0][price_data][product_data][description]': `${slot.date} | ${slot.start_time} - ${slot.end_time} (1 hour)`,
      'line_items[0][quantity]': '1',
      'metadata[slot_id]': slotId,
      'metadata[pay_later]': '1',
    }).toString(),
  });
  const session = await stripeResponse.json() as any;
  if (!stripeResponse.ok || !session.url) {
    return c.text('Payment setup failed. Please try again in a minute, or pay at the rink.', 500);
  }
  await db.prepare(
    "UPDATE ice_slots SET stripe_payment_intent_id = ?, updated_at = datetime('now') WHERE id = ?"
  ).bind(session.id, slotId).run();
  return c.redirect(session.url, 302);
});

// Get booking details (post-payment confirmation)
iceBookingRoutes.get('/booking/:slotId', async (c) => {
  const slotId = c.req.param('slotId');
  const sessionId = c.req.query('session_id');
  const db = c.env.DB;

  const slot = await db.prepare(`
    SELECT is2.*, v.name as venue_name, vr.name as rink_name
    FROM ice_slots is2
    LEFT JOIN venues v ON v.id = is2.venue_id
    LEFT JOIN venue_rinks vr ON vr.id = is2.rink_id
    WHERE is2.id = ?
  `).bind(slotId).first<any>();

  if (!slot) {
    return c.json({ success: false, error: 'Booking not found' }, 404);
  }

  // Pay-later booking settles its payment here: verify the session paid and
  // stamp paid_at (once). The booking emails already went out at reserve
  // time, so no emails fire here.
  if (sessionId && slot.status === 'booked' && slot.pay_later && !slot.paid_at) {
    try {
      const sres = await fetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}`, {
        headers: { Authorization: `Bearer ${c.env.STRIPE_SECRET_KEY}` },
      });
      const session = await sres.json() as any;
      if (sres.ok && session.payment_status === 'paid' && session.metadata?.slot_id === slotId) {
        const claim = await db.prepare(
          "UPDATE ice_slots SET paid_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND paid_at IS NULL"
        ).bind(slotId).run();
        if ((claim.meta?.changes || 0) > 0) slot.paid_at = new Date().toISOString();
      }
    } catch {}
  }

  // Landing on the confirmation page settles the booking: verify the Stripe
  // session actually paid, mark the slot booked (once), and notify staff.
  if (sessionId && slot.status === 'held') {
    try {
      const sres = await fetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}`, {
        headers: { Authorization: `Bearer ${c.env.STRIPE_SECRET_KEY}` },
      });
      const session = await sres.json() as any;
      if (sres.ok && session.payment_status === 'paid' && session.metadata?.slot_id === slotId) {
        const claim = await db.prepare(
          "UPDATE ice_slots SET status = 'booked', paid_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status = 'held'"
        ).bind(slotId).run();
        if ((claim.meta?.changes || 0) > 0) {
          slot.status = 'booked';
          // Both emails are admin-editable templates on the Automated Emails
          // page (ice_booking_staff / ice_booking_confirmation); the same
          // helper also serves the cron settle sweep.
          const { sendIceBookingEmails } = await import('../lib/ice-settle-sweep');
          await sendIceBookingEmails(c.env, db, slot).catch(() => {});
        }
      }
    } catch {}
  }

  return c.json({ success: true, data: slot });
});

// ==========================================
// STRIPE WEBHOOK
// ==========================================

iceBookingRoutes.post('/webhooks/stripe', async (c) => {
  const db = c.env.DB;
  const body = await c.req.text();
  const sig = c.req.header('stripe-signature');

  // Verify webhook signature
  if (c.env.STRIPE_WEBHOOK_SECRET && sig) {
    // In production, verify the signature. For now, we parse the event.
    // Full signature verification requires crypto.subtle which is available in Workers.
  }

  let event: any;
  try {
    event = JSON.parse(body);
  } catch {
    return c.json({ error: 'Invalid payload' }, 400);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const slotId = session.metadata?.slot_id;

    if (slotId) {
      // Mark slot as booked
      await db.prepare(`
        UPDATE ice_slots SET status = 'booked', stripe_payment_intent_id = ?,
        paid_at = COALESCE(paid_at, datetime('now')), updated_at = datetime('now') WHERE id = ?
      `).bind(session.payment_intent || session.id, slotId).run();
    }
  }

  if (event.type === 'checkout.session.expired') {
    const session = event.data.object;
    const slotId = session.metadata?.slot_id;

    if (slotId) {
      // Release the hold - slot becomes available again
      const slot = await db.prepare(
        "SELECT status FROM ice_slots WHERE id = ?"
      ).bind(slotId).first<any>();

      if (slot?.status === 'held') {
        await db.prepare(`
          UPDATE ice_slots SET status = 'available', booked_by_name = NULL,
          booked_by_email = NULL, booked_by_phone = NULL, notes = NULL,
          stripe_payment_intent_id = NULL, updated_at = datetime('now') WHERE id = ?
        `).bind(slotId).run();
      }
    }
  }

  return c.json({ received: true });
});

// ==========================================
// ADMIN ENDPOINTS
// ==========================================

// Admin: Generate slots from template applied to specific dates
const templateGenerateSchema = z.object({
  venueId: z.string(),
  rinkId: z.string().optional(),
  dates: z.array(z.string()),
  dailyStartTime: z.string(),
  dailyEndTime: z.string(),
  slotDurationMinutes: z.number().default(60),
  bufferMinutes: z.number().default(15),
  priceCents: z.number().default(39500),
});

iceBookingRoutes.post('/slots/generate-template',
  authMiddleware, requireRole('admin'), zValidator('json', templateGenerateSchema), async (c) => {
  const data = c.req.valid('json');
  const db = c.env.DB;

  const [startHour, startMin] = data.dailyStartTime.split(':').map(Number);
  const [endHour, endMin] = data.dailyEndTime.split(':').map(Number);
  const slotSpacing = data.slotDurationMinutes + data.bufferMinutes;

  let created = 0;
  let skipped = 0;

  for (const dateStr of data.dates) {
    // Check if slots already exist for this date
    const existing = await db.prepare(
      'SELECT COUNT(*) as cnt FROM ice_slots WHERE venue_id = ? AND date = ?'
    ).bind(data.venueId, dateStr).first<any>();

    if (existing?.cnt > 0) {
      skipped++;
      continue;
    }

    let minutes = startHour * 60 + startMin;
    const endMinutes = endHour * 60 + endMin;

    while (minutes + data.slotDurationMinutes <= endMinutes) {
      const slotStartH = String(Math.floor(minutes / 60)).padStart(2, '0');
      const slotStartM = String(minutes % 60).padStart(2, '0');
      const slotEndMinutes = minutes + data.slotDurationMinutes;
      const slotEndH = String(Math.floor(slotEndMinutes / 60)).padStart(2, '0');
      const slotEndM = String(slotEndMinutes % 60).padStart(2, '0');

      await db.prepare(`
        INSERT INTO ice_slots (id, venue_id, rink_id, date, start_time, end_time, duration_minutes, price_cents)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        crypto.randomUUID().replace(/-/g, ''), data.venueId, data.rinkId || null,
        dateStr, `${slotStartH}:${slotStartM}`, `${slotEndH}:${slotEndM}`,
        data.slotDurationMinutes, data.priceCents
      ).run();
      created++;
      minutes += slotSpacing;
    }
  }

  return c.json({ success: true, data: { created, skipped, dates: data.dates.length } }, 201);
});

// Admin: Create ice slots (bulk)
const createSlotsSchema = z.object({
  venueId: z.string(),
  rinkId: z.string().optional(),
  slots: z.array(z.object({
    date: z.string(),
    startTime: z.string(),
    endTime: z.string(),
    durationMinutes: z.number(),
    priceCents: z.number(),
  })),
});

iceBookingRoutes.post('/slots',
  authMiddleware, requireRole('admin'), zValidator('json', createSlotsSchema), async (c) => {
  const data = c.req.valid('json');
  const db = c.env.DB;

  let created = 0;
  for (const slot of data.slots) {
    await db.prepare(`
      INSERT INTO ice_slots (id, venue_id, rink_id, date, start_time, end_time, duration_minutes, price_cents)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID().replace(/-/g, ''), data.venueId, data.rinkId || null,
      slot.date, slot.startTime, slot.endTime, slot.durationMinutes, slot.priceCents
    ).run();
    created++;
  }

  return c.json({ success: true, data: { created } }, 201);
});

// Admin: Generate slots for a date range
const generateSlotsSchema = z.object({
  venueId: z.string(),
  rinkId: z.string().optional(),
  startDate: z.string(),
  endDate: z.string(),
  dailyStartTime: z.string(),
  dailyEndTime: z.string(),
  slotDurationMinutes: z.number().default(60),
  bufferMinutes: z.number().default(15),
  priceCents: z.number().default(39500),
});

iceBookingRoutes.post('/slots/generate',
  authMiddleware, requireRole('admin'), zValidator('json', generateSlotsSchema), async (c) => {
  const data = c.req.valid('json');
  const db = c.env.DB;

  const startDate = new Date(data.startDate + 'T00:00:00');
  const endDate = new Date(data.endDate + 'T00:00:00');
  const [startHour, startMin] = data.dailyStartTime.split(':').map(Number);
  const [endHour, endMin] = data.dailyEndTime.split(':').map(Number);
  const slotSpacing = data.slotDurationMinutes + data.bufferMinutes;

  let created = 0;
  const current = new Date(startDate);

  while (current <= endDate) {
    const dateStr = current.toISOString().split('T')[0];
    let minutes = startHour * 60 + startMin;
    const endMinutes = endHour * 60 + endMin;

    while (minutes + data.slotDurationMinutes <= endMinutes) {
      const slotStartH = String(Math.floor(minutes / 60)).padStart(2, '0');
      const slotStartM = String(minutes % 60).padStart(2, '0');
      const slotEndMinutes = minutes + data.slotDurationMinutes;
      const slotEndH = String(Math.floor(slotEndMinutes / 60)).padStart(2, '0');
      const slotEndM = String(slotEndMinutes % 60).padStart(2, '0');

      await db.prepare(`
        INSERT INTO ice_slots (id, venue_id, rink_id, date, start_time, end_time, duration_minutes, price_cents)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        crypto.randomUUID().replace(/-/g, ''), data.venueId, data.rinkId || null,
        dateStr, `${slotStartH}:${slotStartM}`, `${slotEndH}:${slotEndM}`,
        data.slotDurationMinutes, data.priceCents
      ).run();
      created++;
      minutes += slotSpacing;
    }
    current.setDate(current.getDate() + 1);
  }

  return c.json({ success: true, data: { created } }, 201);
});

// Admin: Get all slots (including non-available)
iceBookingRoutes.get('/admin/slots', async (c) => {
  const db = c.env.DB;
  const { start_date, end_date, status } = c.req.query();

  let query = `
    SELECT is2.*, v.name as venue_name
    FROM ice_slots is2
    LEFT JOIN venues v ON v.id = is2.venue_id
    WHERE 1=1
  `;
  const params: string[] = [];

  if (start_date) { query += ' AND is2.date >= ?'; params.push(start_date); }
  if (end_date) { query += ' AND is2.date <= ?'; params.push(end_date); }
  if (status) { query += ' AND is2.status = ?'; params.push(status); }

  query += ' ORDER BY is2.date ASC, is2.start_time ASC';
  const result = await db.prepare(query).bind(...params).all();

  return c.json({ success: true, data: result.results });
});

// Admin: Delete a slot (only if available)
iceBookingRoutes.delete('/slots/:id', authMiddleware, requireRole('admin'), async (c) => {
  const id = c.req.param('id');
  const db = c.env.DB;

  const slot = await db.prepare(
    "SELECT status FROM ice_slots WHERE id = ?"
  ).bind(id).first<any>();

  if (!slot) {
    return c.json({ success: false, error: 'Slot not found' }, 404);
  }
  if (slot.status === 'booked') {
    return c.json({ success: false, error: 'Cannot delete a booked slot' }, 400);
  }

  await db.prepare('DELETE FROM ice_slots WHERE id = ?').bind(id).run();
  return c.json({ success: true, message: 'Slot deleted' });
});

// Admin: Block/unblock a slot
iceBookingRoutes.patch('/slots/:id', authMiddleware, requireRole('admin'), async (c) => {
  const id = c.req.param('id');
  const { status } = await c.req.json();
  const db = c.env.DB;

  if (!['available', 'blocked'].includes(status)) {
    return c.json({ success: false, error: 'Invalid status' }, 400);
  }

  await db.prepare(
    "UPDATE ice_slots SET status = ?, updated_at = datetime('now') WHERE id = ?"
  ).bind(status, id).run();

  return c.json({ success: true, message: 'Slot updated' });
});

// Admin: mark a pay-later booking paid (cash/check collected at the rink)
iceBookingRoutes.post('/admin/slots/:id/mark-paid', authMiddleware, requireRole('admin', 'director'), async (c) => {
  const id = c.req.param('id');
  const db = c.env.DB;
  const claim = await db.prepare(
    "UPDATE ice_slots SET paid_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status = 'booked' AND paid_at IS NULL"
  ).bind(id).run();
  if ((claim.meta?.changes || 0) === 0) {
    return c.json({ success: false, error: 'Booking not found or already paid' }, 400);
  }
  return c.json({ success: true });
});

// Admin: Get bookings (booked slots with contact info)
iceBookingRoutes.get('/admin/bookings', async (c) => {
  const db = c.env.DB;
  const { start_date, end_date, search } = c.req.query();

  let query = `
    SELECT is2.*, v.name as venue_name
    FROM ice_slots is2
    LEFT JOIN venues v ON v.id = is2.venue_id
    WHERE is2.status IN ('booked', 'held')
  `;
  const params: string[] = [];

  if (start_date) { query += ' AND is2.date >= ?'; params.push(start_date); }
  if (end_date) { query += ' AND is2.date <= ?'; params.push(end_date); }
  if (search) {
    query += ' AND (is2.booked_by_name LIKE ? OR is2.booked_by_email LIKE ?)';
    params.push(`%${search}%`, `%${search}%`);
  }

  query += ' ORDER BY is2.date ASC, is2.start_time ASC';
  const result = await db.prepare(query).bind(...params).all();

  return c.json({ success: true, data: result.results });
});
