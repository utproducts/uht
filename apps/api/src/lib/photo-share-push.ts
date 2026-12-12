// ==========================================
// Weekend photo-share nudges - Saturday AND Sunday at 9am Central, to
// followers of every event in progress that day. Saturday gets the
// "share the weekend" push; Sunday gets the Championship Sunday variant
// when it is the event's final day. Once per event per day, tracked in
// the notifications log (type 'photo_share'). The Monday 10am last call
// (photo-lastcall.ts) stays separate and unchanged.
// Called from the cron during the 14:00 AND 15:00 UTC hours; this sweep
// checks America/Chicago time itself so 9am means 9am in CST and CDT.
// ==========================================

import { sendExpoPushNotifications, logNotification, createUserNotifications, eventAudience } from './push';

function chicagoNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hour12: false,
    weekday: 'short', hour: 'numeric', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = (t: string) => parts.find(p => p.type === t)?.value || '';
  return {
    weekday: get('weekday'),
    hour: parseInt(get('hour'), 10) % 24,
    date: `${get('year')}-${get('month')}-${get('day')}`,
  };
}

export async function runPhotoSharePushSweep(db: any): Promise<{ events: number; sent: number }> {
  const now = chicagoNow();
  if (now.weekday !== 'Sat' && now.weekday !== 'Sun') return { events: 0, sent: 0 };
  if (now.hour !== 9) return { events: 0, sent: 0 };

  const events = (await db.prepare(`
    SELECT e.id, e.name, date(COALESCE(e.end_date, e.start_date)) AS end_d FROM events e
    WHERE date(e.start_date) <= ? AND date(COALESCE(e.end_date, e.start_date)) >= ?
      AND COALESCE(e.is_test, 0) = 0
      AND NOT EXISTS (
        SELECT 1 FROM notifications n WHERE n.type = 'photo_share' AND n.target_id = e.id
          AND date(n.created_at) = date('now')
      )
  `).bind(now.date, now.date).all()).results || [];

  let total = 0;
  for (const ev of events as any[]) {
    const { tokens, userIds } = await eventAudience(db, ev.id);
    if (tokens.length === 0) continue;

    const finalDay = now.weekday === 'Sun' && ev.end_d === now.date;
    const title = finalDay
      ? `Championship Sunday at ${ev.name}!`
      : `Share your ${ev.name} weekend!`;
    const body = finalDay
      ? `Enjoy every minute of the final day - and keep the photos coming! Open the event, tap Photos, and add your favorites. Every photo goes into the FREE event mosaic sent to all families.`
      : `Big goals, team dinners, hotel hangouts - share the weekend as it happens. Open the event, tap Photos, and upload your favorites. Every photo goes into the FREE event mosaic for all families!`;

    const data = { type: 'event_update', event_id: ev.id };
    const sent = await sendExpoPushNotifications(tokens, title, body, data);
    await logNotification(db, {
      type: 'photo_share', title, body,
      audience: 'event_followers', target_id: ev.id, sent_count: sent, sent_by: 'system',
    });
    await createUserNotifications(db, userIds, title, body, 'event_update', data);
    total += sent;
  }
  return { events: events.length, sent: total };
}
