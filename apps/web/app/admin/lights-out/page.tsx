'use client';

/*
  ADMIN: LIGHTS OUT INVITATIONAL - invite requests from /lights-out.
  Every request lands pending; the star claim is pre-checked against
  game_three_stars (green check = found on a scoresheet). Approving
  sends the "you're in" email to the parent.
*/

import React, { useDeferredValue, useEffect, useMemo, useState } from 'react';

const API = 'https://uht.chad-157.workers.dev/api/lights-out';

function hdrs(extra?: Record<string, string>): Record<string, string> {
  return {
    'X-Dev-Bypass': 'true',
    ...(typeof window !== 'undefined' && localStorage.getItem('uht_token') ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` } : {}),
    ...extra,
  };
}

// Division by birth year, current (2026-27) season - what each kid is now.
// Shared by the rollup cards and the division filter on the table.
const divisionOf = (by: any): string => {
  const y = parseInt(String(by || '').trim(), 10);
  if (!y || y < 2004 || y > 2023) return 'Unknown';
  if (y >= 2018) return 'Mite';
  if (y >= 2016) return 'Squirt';
  if (y >= 2014) return 'Pee Wee';
  if (y >= 2012) return 'Bantam';
  return 'Midget';
};
const posOf = (p: any): string => {
  const s = String(p || '').trim().toUpperCase();
  if (s.startsWith('F')) return 'F';
  if (s.startsWith('D')) return 'D';
  if (s.startsWith('G')) return 'G';
  return '?';
};

// Position caps, mirroring the API's registration gate: goalies per
// division in both cities (Chad, Nov 2026), 36 F / 24 D per division in
// Chicago only (Johnny, 12/15/26). Midget uncapped. Paid rows hold spots.
const DIV_GOALIE_CAPS: Record<string, number> = { Mite: 6, Squirt: 8, 'Pee Wee': 8, Bantam: 6 };
const SKATER_CAPS: Record<string, number> = { F: 36, D: 24 };
const posWordOf = (p: any): string => {
  const k = posOf(p);
  return k === 'F' ? 'forward' : k === 'D' ? 'defense' : 'goalie';
};

// D1 stores timestamps in UTC ("YYYY-MM-DD HH:MM:SS", no zone marker), and
// client-side stamps are ISO with Z. Everything displays in Central time,
// labeled CT, regardless of the viewer's device zone.
const toCtDate = (v: any): Date | null => {
  const s = String(v || '').trim();
  if (!s || s === 'skipped-unsubscribed') return null;
  const iso = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
};
const ctTime = (v: any): string => {
  const d = toCtDate(v);
  if (!d) return '';
  return d.toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT';
};
const ctDate = (v: any): string => {
  const d = toCtDate(v);
  if (!d) return '';
  return d.toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' });
};

const STATUS_STYLES: Record<string, string> = {
  pending: 'bg-amber-50 text-amber-700 border-amber-200',
  pending_payment: 'bg-gray-50 text-gray-500 border-gray-200',
  approved: 'bg-green-50 text-green-700 border-green-200',
  denied: 'bg-red-50 text-red-600 border-red-200',
  invite_requested: 'bg-[#f0f7ff] text-[#0077b0] border-[#bfe0f5]',
  invite_approved: 'bg-green-50 text-green-700 border-green-200',
  invite_denied: 'bg-red-50 text-red-600 border-red-200',
};
const STATUS_LABELS: Record<string, string> = {
  pending: 'PAID - AWAITING APPROVAL',
  pending_payment: 'CHECKOUT NOT COMPLETED',
  approved: 'APPROVED',
  denied: 'DENIED',
  invite_requested: 'INVITE REQUEST - NO STAR',
  invite_approved: 'CODE SENT - AWAITING REGISTRATION',
  invite_denied: 'REQUEST DENIED',
};

export default function LightsOutAdminPage() {
  const [allRows, setAllRows] = useState<any[]>([]);
  // Two cities, one table: every view below runs on the selected city's
  // rows only (old rows have no location and count as St. Louis)
  const [loc, setLoc] = useState<'stl' | 'chicago'>('stl');
  const rows = useMemo(() => allRows.filter((r: any) => (r.location || 'stl') === loc), [allRows, loc]);
  const setRows = setAllRows;
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'registered' | 'incomplete' | 'pending' | 'approved' | 'denied' | 'requests' | 'code_sent' | 'refunded'>('all');
  // Clicking a division card narrows the whole table to that age group -
  // the first step toward building teams per division
  const [divFilter, setDivFilter] = useState<string | null>(null);
  // Position filter pills (Johnny 12/13): find the goalies/defense fast when
  // searching players on the Registrations tab, both cities
  const [posFilter, setPosFilter] = useState<'F' | 'D' | 'G' | null>(null);
  const [q, setQ] = useState('');
  const deferredQ = useDeferredValue(q);
  const [tab, setTab] = useState<'registrations' | 'waitlist' | 'teams' | 'swag' | 'jerseys' | 'schedule'>('registrations');
  const [wq, setWq] = useState(''); // Global Waitlist search
  const [wdiv, setWdiv] = useState<string | null>(null); // Global Waitlist division filter
  const [teamDiv, setTeamDiv] = useState<string | null>(null);
  const [swagItems, setSwagItems] = useState<any[]>([]);
  const [swagLoaded, setSwagLoaded] = useState(false);
  const [newItemName, setNewItemName] = useState('');
  const [jerseyFilter, setJerseyFilter] = useState<'all' | 'picked' | 'goalie' | 'repick' | 'missing'>('all');
  const [nudgeBusy, setNudgeBusy] = useState(false);
  const [nudgeMsg, setNudgeMsg] = useState('');
  const [openRow, setOpenRow] = useState<string | null>(null);
  // The table was rendering every row at once (550+ on St. Louis), which
  // made the page crawl on tablets. Cap the rows drawn; one tap shows all.
  const ROW_CAP = 150;
  const [showAll, setShowAll] = useState(false);
  const [editRow, setEditRow] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<any>({});
  const [editBusy, setEditBusy] = useState(false);
  const [editMsg, setEditMsg] = useState('');
  const [testEmail, setTestEmail] = useState('');
  const [sizesMsg, setSizesMsg] = useState('');
  const [sizesBusy, setSizesBusy] = useState(false);

  const sendSizesTest = async () => {
    const to = testEmail.trim();
    if (!to.includes('@')) { setSizesMsg('Enter the email to send the test to.'); return; }
    setSizesBusy(true);
    setSizesMsg('');
    try {
      const res = await fetch(`${API}/admin/test-sizes-email`, { method: 'POST', headers: hdrs({ 'Content-Type': 'application/json' }), body: JSON.stringify({ to }) });
      const j = await res.json();
      setSizesMsg(j.success ? `Test sent to ${to} (sample player: ${j.data?.sample_player}). Check your inbox, click everything.` : (j.error || 'Test failed.'));
    } catch { setSizesMsg('Test failed - try again.'); }
    setSizesBusy(false);
  };

  const sendSizesBlast = async (count: number) => {
    if (!window.confirm(`Send the sizes email to ${count} famil${count === 1 ? 'y' : 'ies'} that have not gotten one yet? Each gets their own link, and nobody is ever emailed twice.`)) return;
    setSizesBusy(true);
    setSizesMsg('');
    try {
      const res = await fetch(`${API}/admin/send-sizes-emails`, { method: 'POST', headers: hdrs() });
      const j = await res.json();
      setSizesMsg(j.success ? `Sent ${j.data?.sent} emails${j.data?.failed?.length ? ` - FAILED for: ${j.data.failed.join(', ')}` : '.'}` : (j.error || 'Send failed.'));
      load();
    } catch { setSizesMsg('Send failed - try again.'); }
    setSizesBusy(false);
  };

  // The old flow gave up after 4 tries inside ~5 seconds and left a dead
  // "Try again" card, which Chad hit constantly. Now: 6 attempts spread over
  // ~20s, each with its own 25s abort so a hung connection fails and retries
  // instead of stalling, the last good payload lives in localStorage (new
  // tabs and restarts paint instantly from it), and a failed refresh shows
  // the saved copy with a banner naming the actual error instead of a wall.
  const [loadError, setLoadError] = useState(false);
  const [loadErrorDetail, setLoadErrorDetail] = useState('');
  const [cachedAt, setCachedAt] = useState<string | null>(null);
  const CACHE_KEY = 'lo-admin-requests-v2';
  const load = async (attempt = 0) => {
    if (attempt === 0) setLoadError(false);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25000);
    try {
      const res = await fetch(`${API}/admin/requests`, { headers: hdrs(), signal: ctrl.signal });
      clearTimeout(timer);
      const j = await res.json();
      if (!j.success) throw new Error(`HTTP ${res.status}: ${j.error || 'load failed'}`);
      setRows(j.data || []);
      setCachedAt(null);
      setLoadError(false);
      setLoaded(true);
      try { localStorage.setItem(CACHE_KEY, JSON.stringify({ at: new Date().toISOString(), data: j.data || [] })); } catch {}
    } catch (e: any) {
      clearTimeout(timer);
      if (attempt < 5) { setTimeout(() => load(attempt + 1), Math.min(800 * Math.pow(2, attempt), 8000)); return; }
      setLoadErrorDetail(e?.name === 'AbortError' ? 'request timed out' : String(e?.message || e || 'network error'));
      setLoadError(true);
      setLoaded(true);
    }
  };
  // Paint instantly from the last successful fetch (any tab, any day) while
  // the fresh copy loads in the background - the page is opened dozens of
  // times a day at the rink and the ~700-row payload was a spinner wait
  useEffect(() => {
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
        setRows(cached.data);
        setCachedAt(cached.at || '');
        setLoaded(true);
      }
    } catch {}
    load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Standing private register links (bypass sold-out + star/code), one per
  // city, shown beside the city switcher with a copy button
  const [privateLinks, setPrivateLinks] = useState<Record<string, string>>({});
  const [privateCopied, setPrivateCopied] = useState<string | null>(null);
  useEffect(() => {
    fetch(`${API}/admin/private-links`, { headers: hdrs() }).then(r => r.json()).then(j => {
      if (j.success) setPrivateLinks(Object.fromEntries((j.data || []).map((l: any) => [l.city, l.url])));
    }).catch(() => {});
  }, []);

  // Chicago launch: announce the second location to the sold-out waitlist.
  // The endpoint is idempotent (chicago_invite_sent_at per row), sends in
  // batches, and skips anyone already paid for Chicago or unsubscribed.
  const [inviteMsg, setInviteMsg] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteRemaining, setInviteRemaining] = useState<number | null>(null);
  const checkInviteRemaining = async () => {
    try {
      const res = await fetch(`${API}/admin/chicago-waitlist-invites?dry=1`, { method: 'POST', headers: hdrs() });
      const j = await res.json();
      if (j.success) setInviteRemaining(j.data?.remaining ?? null);
    } catch {}
  };
  useEffect(() => { if (loc === 'chicago') checkInviteRemaining(); }, [loc]); // eslint-disable-line react-hooks/exhaustive-deps
  const sendInviteTest = async () => {
    const to = testEmail.trim();
    if (!to.includes('@')) { setInviteMsg('Enter the email to send the test to (box above the table).'); return; }
    setInviteBusy(true); setInviteMsg('');
    try {
      const res = await fetch(`${API}/admin/chicago-waitlist-invites?test=${encodeURIComponent(to)}`, { method: 'POST', headers: hdrs() });
      const j = await res.json();
      setInviteMsg(j.success ? `Test sent to ${to} (sample family: ${j.data?.sampled}). Check the inbox, click the button.` : (j.error || 'Test failed.'));
    } catch { setInviteMsg('Test failed - try again.'); }
    setInviteBusy(false);
  };
  const sendInviteBlast = async () => {
    const n = inviteRemaining ?? 0;
    if (!window.confirm(`Email the Chicago announcement to ${n} waitlist famil${n === 1 ? 'y' : 'ies'}? Sends in batches; nobody is ever emailed twice.`)) return;
    setInviteBusy(true);
    let total = 0;
    try {
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${API}/admin/chicago-waitlist-invites`, { method: 'POST', headers: hdrs() });
        const j = await res.json();
        if (!j.success) { setInviteMsg(j.error || 'Send failed partway - click again to continue, nobody gets a repeat.'); break; }
        total += j.data?.sent || 0;
        setInviteMsg(`Sent ${total} so far - ${j.data?.remaining} to go...`);
        setInviteRemaining(j.data?.remaining ?? 0);
        if ((j.data?.remaining ?? 0) === 0) { setInviteMsg(`Done - the Chicago announcement went to ${total} waitlist families.`); break; }
      }
    } catch { setInviteMsg('Send hit an error - click again to continue, nobody gets a repeat.'); }
    setInviteBusy(false);
  };

  // One-family Chicago invite: covers the goalie-waitlist families the
  // blast skips on purpose, and resends when an email bounced. The badge
  // on the row flips as soon as the server confirms.
  const [chicagoBusy, setChicagoBusy] = useState<string | null>(null);
  const inviteToChicago = async (r: any, resend = false) => {
    if (!window.confirm(`${resend ? 'Resend' : 'Send'} the Chicago announcement to ${r.parent_name} (${r.email}) for ${r.player_name}? They get the register link and can pay right away.`)) return;
    setChicagoBusy(r.id);
    try {
      const res = await fetch(`${API}/admin/requests/${r.id}/chicago-invite`, { method: 'POST', headers: hdrs() });
      const j = await res.json();
      if (j.success) setRows(prev => prev.map(x => x.id === r.id ? { ...x, chicago_invite_sent_at: new Date().toISOString() } : x));
      else window.alert(j.error || 'Send failed.');
    } catch { window.alert('Send failed - try again.'); }
    setChicagoBusy(null);
  };

  // Club team cross-reference: inline edit on the expanded panel. The scan
  // button on the Teams tab fills blanks from scoresheets/rosters.
  const [clubEdit, setClubEdit] = useState<string | null>(null);
  const [clubVal, setClubVal] = useState('');
  const saveClubTeam = async (r: any) => {
    setBusyRow(r.id);
    try {
      const res = await fetch(`${API}/admin/requests/${r.id}/club-team`, {
        method: 'POST', headers: { ...hdrs(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ clubTeam: clubVal.trim() }),
      });
      const j = await res.json();
      if (j.success) {
        setRows(prev => prev.map(x => x.id === r.id ? { ...x, club_team: clubVal.trim() || null, club_team_source: clubVal.trim() ? 'manual' : null } : x));
        setClubEdit(null);
      } else window.alert(j.error || 'Save failed.');
    } catch { window.alert('Save failed - try again.'); }
    setBusyRow(null);
  };
  const scanClubTeams = async () => {
    setBusyRow('club-scan');
    try {
      const res = await fetch(`${API}/admin/club-team-scan`, { method: 'POST', headers: hdrs() });
      const j = await res.json();
      if (j.success) { window.alert(`Checked ${j.data.scanned} players without a club team - matched ${j.data.matched} from scoresheets and rosters.`); load(); }
      else window.alert(j.error || 'Scan failed.');
    } catch { window.alert('Scan failed - try again.'); }
    setBusyRow(null);
  };
  const [busyRow, setBusyRow] = useState<string | null>(null);

  // One-family ST. LOUIS invite from the Global Waitlist: emails the private
  // register link (a spot opened). Stamp flips the button to Resend.
  const inviteToStl = async (r: any, resend = false) => {
    if (!window.confirm(`${resend ? 'Resend' : 'Send'} the St. Louis spot-opened invite to ${r.parent_name} (${r.email}) for ${r.player_name}? They get the private register link and can pay right away.`)) return;
    setChicagoBusy(r.id);
    try {
      const res = await fetch(`${API}/admin/requests/${r.id}/stl-invite`, { method: 'POST', headers: hdrs() });
      const j = await res.json();
      if (j.success) setRows(prev => prev.map(x => x.id === r.id ? { ...x, stl_invite_sent_at: new Date().toISOString() } : x));
      else window.alert(j.error || 'Send failed.');
    } catch { window.alert('Send failed - try again.'); }
    setChicagoBusy(null);
  };

  // Move a player between the two events (St. Louis <-> Chicago). Payment,
  // status, sizes all ride along; the row jumps to the other city tab.
  const switchCity = async (r: any) => {
    const from = (r.location || 'stl') === 'chicago' ? 'Chicago' : 'St. Louis';
    const to = from === 'Chicago' ? 'St. Louis' : 'Chicago';
    if (!window.confirm(`Move ${r.player_name} from ${from} to ${to}? Payment, status, jersey details and sizes come along, and the family gets an official moved email right away (with the updated ${to} graphic if they are registered).`)) return;
    setChicagoBusy(r.id);
    try {
      const res = await fetch(`${API}/admin/requests/${r.id}/switch-city`, { method: 'POST', headers: hdrs() });
      const j = await res.json();
      if (j.success) setRows(prev => prev.map(x => x.id === r.id ? { ...x, location: j.data.location } : x));
      else window.alert(j.error || 'Move failed.');
    } catch { window.alert('Move failed - try again.'); }
    setChicagoBusy(null);
  };

  // Fix misspelled names / wrong info straight on the registration row.
  // Saves only the fields, never touches status, payment, or codes.
  const startEdit = (r: any) => {
    setEditRow(r.id);
    setEditMsg('');
    setEditForm({
      player_name: r.player_name || '', team_name: r.team_name || '', birth_year: r.birth_year || '',
      position: r.position || '', parent_name: r.parent_name || '', email: r.email || '', phone: r.phone || '',
      jersey_name: r.jersey_name || '', jersey_number_request: r.jersey_number_request || '',
      jersey_size: r.jersey_size || '', tee_size: r.tee_size || '',
    });
  };
  const saveEdit = async (id: string) => {
    setEditBusy(true);
    setEditMsg('');
    const payload: any = { ...editForm };
    // player name and email cannot be blanked - drop them if emptied
    if (!String(payload.player_name || '').trim()) delete payload.player_name;
    if (!String(payload.email || '').trim()) delete payload.email;
    try {
      const res = await fetch(`${API}/admin/requests/${id}/details`, {
        method: 'PATCH', headers: hdrs({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      const j = await res.json();
      if (j.success) {
        setRows(prev => prev.map(r => r.id === id ? { ...r, ...payload } : r));
        setEditRow(null);
      } else setEditMsg(j.error || 'Save failed.');
    } catch { setEditMsg('Save failed - try again.'); }
    setEditBusy(false);
  };

  // Refund everything paid on a registration through Stripe and move the
  // row to the Refunded tab. Confirmed in a dialog - this moves real money.
  const refundRow = async (r: any) => {
    const amt = ((r.amount_paid_cents || 0) / 100).toLocaleString();
    if (!window.confirm(`Refund $${amt} to ${r.parent_name} (${r.email}) for ${r.player_name}?\n\nThe money goes back to their card through Stripe (they get Stripe's receipt automatically) and this registration moves to the Refunded tab. This cannot be undone.`)) return;
    setBusy(r.id);
    try {
      const res = await fetch(`${API}/admin/requests/${r.id}/refund`, { method: 'POST', headers: hdrs() });
      const j = await res.json();
      if (j.success) { setOpenRow(null); load(); }
      else window.alert(j.error || 'Refund failed.');
    } catch { window.alert('Refund failed - try again.'); }
    setBusy(null);
  };

  // Team builder: assign a paid player to an event team. Writes through the
  // details endpoint; empty string clears the assignment.
  useEffect(() => {
    if (tab !== 'swag' || swagLoaded) return;
    fetch(`${API}/admin/swag-items`, { headers: hdrs() })
      .then(r => r.json())
      .then(j => { if (j.success) { setSwagItems(j.data || []); setSwagLoaded(true); } })
      .catch(() => {});
  }, [tab, swagLoaded]);

  const updateSwagItem = async (id: string, patch: any) => {
    // Optimistic - the row updates instantly, the server catches up. Patch
    // keys are camelCase for the API; rows use the DB column names.
    const COL: Record<string, string> = { qtyPerPlayer: 'qty_per_player', orderQty: 'order_qty', unitCostCents: 'unit_cost_cents' };
    const local: any = {};
    for (const [k, v] of Object.entries(patch)) local[COL[k] || k] = v;
    setSwagItems(prev => prev.map(it => it.id === id ? { ...it, ...local } : it));
    try {
      await fetch(`${API}/admin/swag-items/${id}`, { method: 'PATCH', headers: hdrs({ 'Content-Type': 'application/json' }), body: JSON.stringify(patch) });
    } catch {}
  };

  const addSwagItem = async () => {
    const name = newItemName.trim();
    if (name.length < 2) return;
    setNewItemName('');
    try {
      const res = await fetch(`${API}/admin/swag-items`, { method: 'POST', headers: hdrs({ 'Content-Type': 'application/json' }), body: JSON.stringify({ name, qtyPerPlayer: 1 }) });
      const j = await res.json();
      if (j.success) setSwagLoaded(false); // refetch with the new row
    } catch {}
  };

  const sendMissingNudge = async (total: number) => {
    if (!window.confirm(`Email all ${total} families still missing a jersey size? Each gets their personal size link.`)) return;
    setNudgeBusy(true);
    setNudgeMsg('Sending...');
    try {
      let sent = 0;
      for (let i = 0; i < 20; i++) {
        const res = await fetch(`${API}/admin/missing-size-emails?key=uht-coaches-2026`, { method: 'POST' });
        const j = await res.json();
        if (!j.success) { setNudgeMsg(j.error || 'Send failed - try again.'); setNudgeBusy(false); return; }
        sent += j.data.sent || 0;
        setNudgeMsg(`Sent ${sent}... ${j.data.remaining} to go`);
        if (!j.data.remaining || !j.data.sent) break;
      }
      setNudgeMsg(`Done - ${sent} reminder${sent === 1 ? '' : 's'} sent. Already-nudged-today families were skipped.`);
    } catch {
      setNudgeMsg('Send failed - try again.');
    }
    setNudgeBusy(false);
  };

  const assignTeam = async (id: string, team: string | null) => {
    setBusy(id);
    try {
      const res = await fetch(`${API}/admin/requests/${id}/details`, {
        method: 'PATCH', headers: hdrs({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ assigned_team: team || '' }),
      });
      const j = await res.json();
      if (j.success) setRows(prev => prev.map(r => r.id === id ? { ...r, assigned_team: team } : r));
    } catch {}
    setBusy(null);
  };
  // Existing team names per division, for the row dropdowns
  const teamsByDiv: Record<string, string[]> = {};
  for (const r of rows) {
    if (r.assigned_team) {
      const d = divisionOf(r.birth_year);
      const list = (teamsByDiv[d] = teamsByDiv[d] || []);
      if (!list.includes(r.assigned_team)) list.push(r.assigned_team);
    }
  }
  for (const d of Object.keys(teamsByDiv)) teamsByDiv[d].sort();

  const setStatus = async (id: string, status: string) => {
    setBusy(id);
    try {
      const res = await fetch(`${API}/admin/requests/${id}`, {
        method: 'PATCH', headers: hdrs({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status }),
      });
      const j = await res.json();
      if (j.success) setRows(prev => prev.map(r => r.id === id ? { ...r, status } : r));
    } catch {}
    setBusy(null);
  };

  // Registered = actually paid (matches the overview tile). Incomplete =
  // started checkout, never paid. Requests = everything that arrived through
  // the invite-request door, INCLUDING converts that have since registered -
  // staff kept losing track of them when they vanished from this tab.
  const isReq = (r: any) => String(r.status).startsWith('invite_');
  const fromRequest = (r: any) => r.star_event_id === 'invite-request';
  const fromWaitlist = (r: any) => r.star_event_id === 'goalie-waitlist';
  // Refunded rows keep their paid amount for the record but count nowhere:
  // not in money totals, divisions, goalie caps, swag, or team building
  const isPaid = (r: any) => !isReq(r) && (r.amount_paid_cents || 0) > 0 && r.status !== 'refunded';

  // Paid spots held per city + division + position, so a nomination can be
  // flagged FULL before staff approves it over the cap. Counts all cities
  // (the waitlist tab spans both), each row judged against its own city.
  const heldByKey: Record<string, number> = {};
  for (const x of allRows) {
    if (!isPaid(x)) continue;
    const k = `${x.location || 'stl'}|${(x.age_level as string) || divisionOf(x.birth_year)}|${posOf(x.position)}`;
    heldByKey[k] = (heldByKey[k] || 0) + 1;
  }
  const capStatus = (r: any): { div: string; posWord: string; held: number; cap: number; full: boolean } | null => {
    const rloc = (r.location || 'stl') as string;
    const d = (r.age_level as string) || divisionOf(r.birth_year);
    const p = posOf(r.position);
    const gcap = DIV_GOALIE_CAPS[d];
    if (!gcap) return null; // Midget and Unknown are uncapped
    const cap = p === 'G' ? gcap : rloc === 'chicago' && SKATER_CAPS[p] ? SKATER_CAPS[p] : 0;
    if (!cap) return null;
    const held = heldByKey[`${rloc}|${d}|${p}`] || 0;
    return { div: d, posWord: posWordOf(r.position), held, cap, full: held >= cap };
  };
  // Send Code, with a stop sign when the position is already at cap - the
  // invite code bypasses the sold-out gate, so this is the over-cap moment
  const sendCodeGuard = (r: any) => {
    const cs = capStatus(r);
    if (cs?.full && !window.confirm(
      `${cs.div} ${cs.posWord} spots are FULL (${cs.held}/${cs.cap} paid). The invite code bypasses the cap, so this family can still register and pay - putting the division OVER the limit.\n\nSend the code anyway?`)) return;
    setStatus(r.id, 'invite_approved');
  };
  // Request lifecycle: Requests = waiting on review. Approving moves them to
  // Code Sent. Registering moves them to Registered. Nothing stays behind,
  // so a zero Requests pill means nothing is being missed.
  // Waitlist families live on the Global Waitlist tab now, not here
  const regRows = rows.filter(r => r.status !== 'waitlist' && r.status !== 'goalie_waitlist');
  const counts = { all: regRows.length, registered: 0, incomplete: 0, pending: 0, approved: 0, denied: 0, requests: 0, code_sent: 0, refunded: 0 } as Record<string, number>;
  for (const r of regRows) {
    if (r.status === 'invite_requested') counts.requests++;
    else if (r.status === 'invite_approved') counts.code_sent++;
    else if (r.status === 'denied' || r.status === 'invite_denied') counts.denied++;
    else counts[r.status] = (counts[r.status] || 0) + 1;
    if (isPaid(r)) counts.registered++;
    else if (!isReq(r) && r.status !== 'goalie_waitlist' && r.status !== 'waitlist' && r.status !== 'refunded') counts.incomplete++;
  }
  // Deferred: typing in the search box repaints the box instantly and lets
  // the ~150-row table re-filter a beat later, instead of blocking each key
  const needle = deferredQ.trim().toLowerCase();
  const posCounts = { F: 0, D: 0, G: 0 } as Record<string, number>;
  for (const r of regRows) { const p = posOf(r.position); if (p in posCounts) posCounts[p]++; }
  const visible = regRows.filter(r => {
    if (divFilter && (r.age_level || divisionOf(r.birth_year)) !== divFilter) return false;
    if (posFilter && posOf(r.position) !== posFilter) return false;
    if (needle && !`${r.player_name || ''} ${r.parent_name || ''} ${r.email || ''} ${r.team_name || ''} ${r.invite_code || ''}`.toLowerCase().includes(needle)) return false;
    if (filter === 'all') return true;
    if (filter === 'requests') return r.status === 'invite_requested';
    if (filter === 'code_sent') return r.status === 'invite_approved';
    if (filter === 'denied') return r.status === 'denied' || r.status === 'invite_denied';
    if (filter === 'registered') return isPaid(r);
    if (filter === 'incomplete') return !isReq(r) && !isPaid(r) && r.status !== 'goalie_waitlist' && r.status !== 'waitlist' && r.status !== 'refunded';
    return r.status === filter;
  });
  const shownRows = showAll ? visible : visible.slice(0, ROW_CAP);

  // Chicago-invite state for a waitlist row, straight off the row's own
  // chicago_invite_sent_at stamp (the blast and the signup auto-send both
  // write it; 'skipped-unsubscribed' means we honored an unsubscribe)
  const chicagoChip = (r: any): { label: string; cls: string } | null => {
    if (r.status !== 'waitlist' && r.status !== 'goalie_waitlist') return null;
    const v = String(r.chicago_invite_sent_at || '');
    if (v === 'skipped-unsubscribed') return { label: 'CHICAGO SKIPPED - UNSUBSCRIBED', cls: 'bg-gray-50 text-gray-500 border-gray-200' };
    if (v) return { label: `INVITED TO CHICAGO ${ctDate(v).toUpperCase()}`, cls: 'bg-[#f0f7ff] text-[#0a6ebd] border-[#bfe0f5]' };
    return { label: 'NOT INVITED TO CHICAGO', cls: 'bg-amber-50 text-amber-700 border-amber-200' };
  };

  // One chip that tells the whole story (shown in the expanded panel)
  const chipFor = (r: any): { label: string; cls: string } => {
    const st = String(r.status);
    const paid = r.amount_paid_cents || 0;
    if (st === 'invite_requested') return { label: 'NEEDS REVIEW', cls: 'bg-amber-50 text-amber-700 border-amber-200' };
    if (st === 'invite_approved') return { label: 'CODE SENT - NOT REGISTERED YET', cls: 'bg-[#f0f7ff] text-[#0077b0] border-[#bfe0f5]' };
    if (st === 'goalie_waitlist') {
      // Chicago position caps (12/15): forwards and defense share this
      // waitlist status with their real position on the row
      const pw = posOf(r.position) === 'F' ? 'FORWARD' : posOf(r.position) === 'D' ? 'DEFENSE' : 'GOALIE';
      return { label: `${pw} WAITLIST - POSITION AT CAP`, cls: 'bg-orange-50 text-orange-700 border-orange-200' };
    }
    if (st === 'waitlist') return { label: `SOLD-OUT WAITLIST${r.age_level ? ' - ' + String(r.age_level).toUpperCase() : ''}`, cls: 'bg-orange-50 text-orange-700 border-orange-200' };
    if (st === 'refunded') return { label: `REFUNDED - $${((paid) / 100).toLocaleString()} RETURNED`, cls: 'bg-gray-100 text-gray-600 border-gray-300' };
    if (st === 'invite_denied' || st === 'denied') return { label: 'DENIED', cls: 'bg-red-50 text-red-600 border-red-200' };
    if (st === 'pending_payment') return { label: 'CHECKOUT ABANDONED', cls: 'bg-gray-50 text-gray-500 border-gray-200' };
    if (st === 'pending') return { label: 'PAID - NEEDS APPROVAL', cls: 'bg-amber-50 text-amber-700 border-amber-200' };
    if (paid >= 55000) return { label: 'IN - PAID IN FULL', cls: 'bg-green-50 text-green-700 border-green-200' };
    return { label: `IN - $${((55000 - paid) / 100).toLocaleString()} BALANCE DUE`, cls: 'bg-green-50 text-green-700 border-green-200' };
  };

  return (
    <div className="max-w-[1500px] mx-auto px-6 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-[#1d1d1f]">Lights Out Invitational</h1>
          <p className="text-sm text-[#6e6e73] mt-1 mb-4">
            {loc === 'stl'
              ? 'St. Louis - sold out in 7 days. Registrations, team building, swag, jerseys and the schedule all live here.'
              : 'Chicago - the second location (Rosemont, IL). Registrations, requests and codes for Chicago live here.'}
          </p>
        </div>
        {/* City switcher - every tab below shows only the selected city */}
        <div className="flex flex-col items-end gap-2 self-start">
          <div className="flex rounded-xl border border-[#e8e8ed] overflow-hidden text-sm font-bold">
            {([['stl', 'St. Louis'], ['chicago', 'Chicago']] as const).map(([k, label]) => (
              <button key={k} onClick={() => { setLoc(k); setDivFilter(null); setPosFilter(null); setFilter('all'); setShowAll(false); }}
                className={`px-5 py-2.5 transition ${loc === k ? 'bg-[#003e79] text-white' : 'bg-white text-[#003e79] hover:bg-[#f0f7ff]'}`}>
                {label}
              </button>
            ))}
          </div>
          {/* Private register link: bypasses sold-out and the star/code
              requirement - send it only to families staff hand-picked */}
          {privateLinks[loc] && (
            <button onClick={() => {
              navigator.clipboard?.writeText(privateLinks[loc]).then(() => {
                setPrivateCopied(loc);
                setTimeout(() => setPrivateCopied(null), 2500);
              }).catch(() => window.prompt('Copy the private register link:', privateLinks[loc]));
            }}
              title={privateLinks[loc]}
              className="px-3 py-1.5 rounded-lg bg-white border border-[#0077b0] text-[#0077b0] text-[11px] font-bold hover:bg-[#f0fbff] transition">
              {privateCopied === loc ? 'Copied - paste into an email' : `Copy private register link (${loc === 'stl' ? 'St. Louis' : 'Chicago'})`}
            </button>
          )}
        </div>
      </div>

      {/* Platform menu - one bar across the top, each section is a tab */}
      <div className="flex flex-wrap gap-1 mb-6 border-b border-[#e8e8ed]">
        {([['registrations', 'Registrations'], ['waitlist', 'Global Waitlist'], ['teams', 'Teams'], ['swag', 'Swag'], ['jerseys', 'Jerseys'], ['schedule', 'Schedule']] as const).map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)}
            className={`px-5 py-2.5 text-sm font-bold rounded-t-xl border-b-2 -mb-px transition ${tab === k
              ? 'border-[#003e79] text-[#003e79] bg-[#f0f7ff]'
              : 'border-transparent text-[#6e6e73] hover:text-[#003e79] hover:bg-[#f8f8fa]'}`}>
            {label}
          </button>
        ))}
      </div>

      {/* Chicago launch panel: the one-time announcement to the sold-out
          waitlist. Lives on the Chicago city only; disappears once sent. */}
      {loc === 'chicago' && tab === 'registrations' && loaded && (inviteRemaining === null || inviteRemaining > 0) && (
        <div className="bg-[#f0f7ff] border border-[#bfe0f5] rounded-2xl px-5 py-4 mb-5">
          <p className="text-sm font-bold text-[#003e79]">Invite the waitlist to Chicago</p>
          <p className="text-xs text-[#6e6e73] mt-1 mb-3">
            {inviteRemaining === null ? 'Checking who is still waiting...' : `${inviteRemaining} waitlist families have not been told about Chicago yet.`} They were promised first crack at the second location - this email keeps that promise, with the register link. Families who already paid for Chicago or unsubscribed are skipped automatically.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input value={testEmail} onChange={e => setTestEmail(e.target.value)} placeholder="you@email.com"
              className="border border-[#d2d2d7] rounded-lg px-3 py-2 text-sm w-56" />
            <button onClick={sendInviteTest} disabled={inviteBusy}
              className="px-4 py-2 rounded-lg text-sm font-bold border border-[#003e79] text-[#003e79] hover:bg-white disabled:opacity-50">
              Send me a test
            </button>
            <button onClick={sendInviteBlast} disabled={inviteBusy || !inviteRemaining}
              className="px-4 py-2 rounded-lg text-sm font-bold bg-[#003e79] text-white hover:bg-[#00305e] disabled:opacity-50">
              {inviteBusy ? 'Sending...' : `Invite all ${inviteRemaining ?? ''} waitlist families`}
            </button>
          </div>
          {inviteMsg && <p className="text-xs font-semibold text-[#003e79] mt-2">{inviteMsg}</p>}
        </div>
      )}

      {/* Money strip + division rollup. Collected sums every paid Lights Out
          registration; Still Owed is what the deposit families have left on
          the $550 full price. Divisions use the current (2026-27) season -
          what each kid is right now. */}
      {tab === 'registrations' && loaded && rows.length > 0 && (() => {
        const paidRows = rows.filter((r: any) => isPaid(r));
        const collected = paidRows.reduce((s: number, r: any) => s + (r.amount_paid_cents || 0), 0);
        const owed = paidRows.reduce((s: number, r: any) => s + Math.max(0, 55000 - (r.amount_paid_cents || 0)), 0);
        const onDeposit = paidRows.filter((r: any) => (r.amount_paid_cents || 0) < 55000).length;
        const money = (cents: number) => '$' + Math.round(cents / 100).toLocaleString();

        const ORDER = ['Mite', 'Squirt', 'Pee Wee', 'Bantam', 'Midget', 'Unknown'];
        const YEARS_LABEL: Record<string, string> = { Mite: '2018+', Squirt: '2016-17', 'Pee Wee': '2014-15', Bantam: '2012-13', Midget: '2011 & older' };
        const agg: Record<string, { paid: number; req: number; wait: number; years: Record<string, number>; pos: Record<string, number> }> = {};
        for (const r of rows) {
          if (!isPaid(r) && !isReq(r) && r.status !== 'goalie_waitlist' && r.status !== 'waitlist') continue; // abandoned checkouts don't count
          const d = (r.age_level as string) || divisionOf(r.birth_year);
          const a = (agg[d] = agg[d] || { paid: 0, req: 0, wait: 0, years: {}, pos: {} });
          if (isPaid(r)) {
            a.paid++;
            const yk = String(r.birth_year || '?').trim();
            a.years[yk] = (a.years[yk] || 0) + 1;
            const pk = posOf(r.position);
            a.pos[pk] = (a.pos[pk] || 0) + 1;
          } else if (r.status === 'goalie_waitlist' || r.status === 'waitlist') a.wait++;
          else a.req++;
        }
        // At the cap, the public page routes new players at that position
        // to the free waitlist automatically (caps defined at module scope).
        const shown = ORDER.filter(d => agg[d]);
        return (
          <div className="mb-5">
            <div className="grid grid-cols-2 gap-3 mb-4 sm:max-w-md">
              <div className="bg-white border border-[#e8e8ed] rounded-2xl px-4 py-3 shadow-sm">
                <p className="text-[11px] font-bold text-[#6e6e73] uppercase tracking-wide">Collected</p>
                <p className="text-2xl font-black text-green-700 leading-tight">{money(collected)}</p>
                <p className="text-[11px] text-[#86868b] font-semibold leading-snug">{paidRows.length} paid registration{paidRows.length === 1 ? '' : 's'}</p>
              </div>
              <div className="bg-white border border-[#e8e8ed] rounded-2xl px-4 py-3 shadow-sm">
                <p className="text-[11px] font-bold text-[#6e6e73] uppercase tracking-wide">Still owed</p>
                <p className="text-2xl font-black text-amber-600 leading-tight">{money(owed)}</p>
                <p className="text-[11px] text-[#86868b] font-semibold leading-snug">{owed > 0 ? `${onDeposit} on deposit of the $550 full price` : 'everyone is paid in full'}</p>
              </div>
            </div>
            {shown.length > 0 && (
              <>
                <div className="flex items-center gap-2.5 mb-2">
                  <p className="text-[11px] font-bold text-[#86868b] uppercase tracking-widest">Divisions</p>
                  {divFilter ? (
                    <button onClick={() => setDivFilter(null)}
                      className="text-[11px] font-bold text-white bg-[#003e79] rounded-full px-2.5 py-0.5 hover:bg-[#00315f] transition">
                      Showing {divFilter} only · clear
                    </button>
                  ) : (
                    <span className="text-[11px] text-[#a1a1a6] font-semibold">click a card to see that age group&apos;s players below</span>
                  )}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                  {shown.map(d => {
                    const a = agg[d];
                    const g = a.pos['G'] || 0;
                    const cap = DIV_GOALIE_CAPS[d];
                    const goalieFull = !!cap && g >= cap;
                    // Chicago skater caps (Johnny 12/15): 36 F / 24 D per
                    // division, Midget uncapped - same divisions as goalies
                    const fCap = loc === 'chicago' && cap ? SKATER_CAPS.F : 0;
                    const dCap = loc === 'chicago' && cap ? SKATER_CAPS.D : 0;
                    const nF = a.pos['F'] || 0, nD = a.pos['D'] || 0;
                    return (
                      <div key={d} onClick={() => setDivFilter(divFilter === d ? null : d)}
                        className={`rounded-2xl px-4 py-3 shadow-sm cursor-pointer transition select-none border ${divFilter === d
                          ? 'bg-[#f0f7ff] border-[#003e79] ring-1 ring-inset ring-[#003e79]'
                          : 'bg-white border-[#e8e8ed] hover:border-[#003e79]/50'}`}>
                        <div className="flex items-baseline justify-between gap-2">
                          <p className="text-[11px] font-bold text-[#6e6e73] uppercase tracking-wide">{d}</p>
                          {!!YEARS_LABEL[d] && <p className="text-[10px] text-[#a1a1a6] font-semibold whitespace-nowrap">{YEARS_LABEL[d]}</p>}
                        </div>
                        <p className="text-2xl font-black text-[#003e79] leading-tight">
                          {a.paid}<span className="text-[11px] font-bold text-[#86868b] ml-1.5">paid</span>
                        </p>
                        <div className="flex gap-3 mt-1.5">
                          <div>
                            <p className="text-[9px] font-bold text-[#a1a1a6] uppercase tracking-wide">Fwd</p>
                            <p className={`text-sm font-bold leading-tight ${fCap && nF >= fCap ? 'text-orange-600' : 'text-[#1d1d1f]'}`}>{nF}{fCap ? `/${fCap}` : ''}</p>
                          </div>
                          <div>
                            <p className="text-[9px] font-bold text-[#a1a1a6] uppercase tracking-wide">Def</p>
                            <p className={`text-sm font-bold leading-tight ${dCap && nD >= dCap ? 'text-orange-600' : 'text-[#1d1d1f]'}`}>{nD}{dCap ? `/${dCap}` : ''}</p>
                          </div>
                          <div>
                            <p className="text-[9px] font-bold text-[#a1a1a6] uppercase tracking-wide">Goalie</p>
                            <p className={`text-sm font-bold leading-tight ${goalieFull ? 'text-orange-600' : 'text-[#1d1d1f]'}`}>{g}{cap ? `/${cap}` : ''}</p>
                          </div>
                        </div>
                        <p className="text-[10px] text-[#a1a1a6] font-semibold leading-snug mt-1.5">
                          {Object.entries(a.years).sort((a2, b2) => a2[0].localeCompare(b2[0])).map(([y, n]) => `${y}: ${n}`).join(' · ') || 'none paid yet'}
                        </p>
                        {(a.req > 0 || a.wait > 0 || goalieFull) && (
                          <div className="flex flex-wrap gap-1 mt-1.5">
                            {goalieFull && (
                              <span className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded-full bg-orange-50 text-orange-700 border border-orange-200">
                                Goalies full{a.wait ? ` · ${a.wait} waiting` : ''}
                              </span>
                            )}
                            {!goalieFull && a.wait > 0 && (
                              <span className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded-full bg-orange-50 text-orange-700 border border-orange-200">
                                {a.wait} on waitlist
                              </span>
                            )}
                            {a.req > 0 && (
                              <span className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                                {a.req} requested
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        );
      })()}

      {/* Swag order: jersey + tee size totals across paid registrations, so
          ordering is one glance - plus who still has not picked */}
      {tab === 'swag' && loaded && (() => {
        const paid = rows.filter((r: any) => isPaid(r));
        if (paid.length === 0) return <div className="bg-white rounded-2xl shadow-sm border border-[#e8e8ed] p-10 text-center text-sm text-[#86868b]">No paid registrations yet.</div>;
        const SWAG_STATUS: Record<string, { label: string; cls: string }> = {
          not_ordered: { label: 'Not ordered', cls: 'bg-gray-50 text-gray-500 border-gray-200' },
          ordered: { label: 'Ordered', cls: 'bg-[#f0f7ff] text-[#0a6ebd] border-[#bfe0f5]' },
          sample: { label: 'Sample received', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
          shipped: { label: 'Shipped', cls: 'bg-green-50 text-green-700 border-green-200' },
        };
        const collectedCents = paid.reduce((t: number, r: any) => t + (r.amount_paid_cents || 0), 0);
        const owedCents = paid.reduce((t: number, r: any) => t + Math.max(0, 55000 - (r.amount_paid_cents || 0)), 0);
        const onDeposit = paid.filter((r: any) => (r.amount_paid_cents || 0) < 55000).length;
        const swagCostCents = swagItems.reduce((t, it) => t + (it.unit_cost_cents != null ? (it.order_qty ?? (it.qty_per_player || 1) * 225) * it.unit_cost_cents : 0), 0);
        // Profit assumes every deposit balance comes in (Chad: it will)
        const profitCents = collectedCents + owedCents - swagCostCents;
        const usd = (c2: number) => (c2 < 0 ? '-$' : '$') + Math.abs(c2 / 100).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 });
        return (
          <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5 lg:max-w-4xl">
            <div className="bg-white border border-[#e8e8ed] rounded-2xl px-4 py-3 shadow-sm">
              <p className="text-[11px] font-bold text-[#6e6e73] uppercase tracking-wide">Collected</p>
              <p className="text-2xl font-black text-green-700 leading-tight">{usd(collectedCents)}</p>
              <p className="text-[11px] text-[#86868b] font-semibold leading-snug">{paid.length} paid registrations</p>
            </div>
            <div className="bg-white border border-[#e8e8ed] rounded-2xl px-4 py-3 shadow-sm">
              <p className="text-[11px] font-bold text-[#6e6e73] uppercase tracking-wide">Still owed</p>
              <p className="text-2xl font-black text-amber-600 leading-tight">{usd(owedCents)}</p>
              <p className="text-[11px] text-[#86868b] font-semibold leading-snug">{owedCents > 0 ? `${onDeposit} on deposit of the $550 full price` : 'everyone is paid in full'}</p>
            </div>
            <div className="bg-white border border-[#e8e8ed] rounded-2xl px-4 py-3 shadow-sm">
              <p className="text-[11px] font-bold text-[#6e6e73] uppercase tracking-wide">Swag cost</p>
              <p className="text-2xl font-black text-[#003e79] leading-tight">{usd(swagCostCents)}</p>
              <p className="text-[11px] text-[#86868b] font-semibold leading-snug">from the item costs below</p>
            </div>
            <div className="bg-white border border-[#e8e8ed] rounded-2xl px-4 py-3 shadow-sm">
              <p className="text-[11px] font-bold text-[#6e6e73] uppercase tracking-wide">Profit</p>
              <p className={`text-2xl font-black leading-tight ${profitCents >= 0 ? 'text-green-700' : 'text-red-600'}`}>{usd(profitCents)}</p>
              <p className="text-[11px] text-[#86868b] font-semibold leading-snug">collected + owed - swag, before event expenses + sponsorships</p>
            </div>
          </div>
          <div className="bg-white border border-[#e8e8ed] rounded-2xl px-4 py-3 shadow-sm mb-5">
            <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
              <p className="text-[11px] font-bold uppercase tracking-widest text-[#86868b]">
                Item tracker - ordering 225 per item ({paid.length} players registered)
              </p>
              <div className="flex items-center gap-2">
                <input value={newItemName} onChange={e => setNewItemName(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') addSwagItem(); }}
                  placeholder="Add an item..."
                  className="border border-[#e0e0e5] rounded-lg px-3 py-1 text-xs w-40 focus:ring-2 focus:ring-[#003e79]/20 outline-none" />
                <button onClick={addSwagItem} disabled={newItemName.trim().length < 2}
                  className="px-3 py-1 rounded-full text-xs font-bold border border-[#003e79] text-[#003e79] bg-white hover:bg-[#f0f7ff] disabled:opacity-40">Add</button>
              </div>
            </div>
            {!swagLoaded ? (
              <p className="text-sm text-[#86868b] py-2">Loading items...</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  <thead>
                    <tr className="text-left border-b border-[#e8e8ed]">
                      <th className="py-1.5 pr-4 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Item</th>
                      <th className="py-1.5 pr-4 text-[10px] font-bold text-[#86868b] uppercase tracking-wide text-center">Order qty</th>
                      <th className="py-1.5 pr-4 text-[10px] font-bold text-[#86868b] uppercase tracking-wide text-right">Item cost</th>
                      <th className="py-1.5 pr-4 text-[10px] font-bold text-[#86868b] uppercase tracking-wide text-right">Total cost</th>
                      <th className="py-1.5 pr-4 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Status</th>
                      <th className="py-1.5 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Tracking</th>
                    </tr>
                  </thead>
                  <tbody>
                    {swagItems.map(it => {
                      const st = SWAG_STATUS[it.status] || SWAG_STATUS.not_ordered;
                      const isUrl = /^https?:\/\//i.test(String(it.tracking || ''));
                      const qty = it.order_qty ?? (it.qty_per_player || 1) * 225;
                      const lineCents = it.unit_cost_cents != null ? qty * it.unit_cost_cents : null;
                      return (
                        <tr key={it.id} className="border-b border-[#f8f8fa] last:border-0">
                          <td className="py-1.5 pr-4 font-semibold text-[#1d1d1f] whitespace-nowrap">{it.name}</td>
                          <td className="py-1.5 pr-4 text-center">
                            <input type="number" min={0} defaultValue={qty} key={`q-${it.id}-${it.order_qty ?? ''}`}
                              onBlur={e => { const v = parseInt(e.target.value, 10); if (!isNaN(v) && v !== qty) updateSwagItem(it.id, { orderQty: v }); }}
                              onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                              className="border border-[#e0e0e5] rounded-lg px-2 py-1 text-xs w-20 text-center font-bold text-[#003e79] focus:ring-2 focus:ring-[#003e79]/20 outline-none" />
                          </td>
                          <td className="py-1.5 pr-4 text-right">
                            <div className="inline-flex items-center gap-0.5">
                              <span className="text-xs text-[#86868b] font-semibold">$</span>
                              <input type="number" min={0} step="0.01" defaultValue={it.unit_cost_cents != null ? (it.unit_cost_cents / 100).toFixed(2) : ''} key={`c-${it.id}-${it.unit_cost_cents ?? ''}`}
                                placeholder="0.00"
                                onBlur={e => { const raw = e.target.value.trim(); const cents = raw === '' ? null : Math.round(parseFloat(raw) * 100); if (raw === '' ? it.unit_cost_cents != null : (!isNaN(cents as number) && cents !== it.unit_cost_cents)) updateSwagItem(it.id, { unitCostCents: cents }); }}
                                onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                                className="border border-[#e0e0e5] rounded-lg px-2 py-1 text-xs w-20 text-right focus:ring-2 focus:ring-[#003e79]/20 outline-none" />
                            </div>
                          </td>
                          <td className="py-1.5 pr-4 text-right font-black text-[#003e79] whitespace-nowrap">
                            {lineCents != null ? '$' + (lineCents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : <span className="text-[#c7c7cc] font-semibold">-</span>}
                          </td>
                          <td className="py-1.5 pr-4">
                            <select value={it.status} onChange={e => updateSwagItem(it.id, { status: e.target.value })}
                              className={`border rounded-full px-2.5 py-1 text-[11px] font-bold ${st.cls}`}>
                              <option value="not_ordered">Not ordered</option>
                              <option value="ordered">Ordered</option>
                              <option value="sample">Sample received</option>
                              <option value="shipped">Shipped</option>
                            </select>
                          </td>
                          <td className="py-1.5">
                            <div className="flex items-center gap-1.5">
                              <input defaultValue={it.tracking || ''} key={`${it.id}-${it.tracking || ''}`}
                                onBlur={e => { if (e.target.value !== (it.tracking || '')) updateSwagItem(it.id, { tracking: e.target.value }); }}
                                onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                                placeholder="Tracking # or link"
                                className="border border-[#e0e0e5] rounded-lg px-2 py-1 text-xs w-44 focus:ring-2 focus:ring-[#003e79]/20 outline-none" />
                              {isUrl && <a href={it.tracking} target="_blank" rel="noreferrer" className="text-[11px] font-bold text-[#0a6ebd] hover:underline whitespace-nowrap">Open</a>}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    <tr className="border-t-2 border-[#e8e8ed]">
                      <td className="py-2 pr-4 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Total</td>
                      <td className="py-2 pr-4 text-center font-black text-[#003e79]">{swagItems.reduce((t, it) => t + (it.order_qty ?? (it.qty_per_player || 1) * 225), 0).toLocaleString()}</td>
                      <td className="py-2 pr-4"></td>
                      <td className="py-2 pr-4 text-right font-black text-[#003e79] whitespace-nowrap">
                        {(() => { const c2 = swagItems.reduce((t, it) => t + (it.unit_cost_cents != null ? (it.order_qty ?? (it.qty_per_player || 1) * 225) * it.unit_cost_cents : 0), 0); return c2 > 0 ? '$' + (c2 / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-'; })()}
                      </td>
                      <td className="py-2 pr-4"></td>
                      <td className="py-2"></td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
            <p className="text-[11px] text-[#86868b] mt-2">Everything saves as you change it. Order quantities default to 225 per item (450 for the two jerseys) - type any number to override. Enter each item&apos;s cost and the line and grand totals fill in.</p>
          </div>
          </>
        );
      })()}

      {tab === 'registrations' && <>
      <div className="flex flex-wrap items-center gap-2 mb-5">
        <div className="relative">
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search player, parent, team, email, code..."
            className="border border-[#e0e0e5] rounded-full pl-4 pr-8 py-1.5 text-sm w-72 bg-white focus:ring-2 focus:ring-[#003e79]/20 focus:border-[#003e79]/40 outline-none" />
          {q && (
            <button onClick={() => setQ('')} aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full bg-[#e8e8ed] text-[#6e6e73] text-[11px] font-bold leading-none hover:bg-[#d2d2d7]">
              ×
            </button>
          )}
        </div>
        {(['all', 'registered', 'pending', 'requests', 'code_sent', 'incomplete', 'refunded', 'denied'] as const).map(fk => (
          <button key={fk} onClick={() => { setFilter(fk); setShowAll(false); }}
            className={`px-4 py-1.5 rounded-full text-sm font-semibold border transition ${filter === fk ? 'bg-[#003e79] text-white border-[#003e79]' : 'bg-white text-[#3d3d3d] border-[#e8e8ed] hover:border-[#003e79]/40'}`}>
            {fk === 'all' ? 'All' : fk === 'code_sent' ? 'Code Sent' : fk === 'pending' ? 'Needs Approval' : fk[0].toUpperCase() + fk.slice(1)} ({counts[fk] || 0})
          </button>
        ))}
        <span className="w-px h-5 bg-[#e0e0e5] mx-1 hidden sm:block" />
        {([['F', 'Forwards'], ['D', 'Defense'], ['G', 'Goalies']] as const).map(([pk, label]) => (
          <button key={pk} onClick={() => { setPosFilter(posFilter === pk ? null : pk); setShowAll(false); }}
            className={`px-4 py-1.5 rounded-full text-sm font-semibold border transition ${posFilter === pk ? 'bg-[#0a6ebd] text-white border-[#0a6ebd]' : 'bg-white text-[#3d3d3d] border-[#e8e8ed] hover:border-[#0a6ebd]/40'}`}>
            {label} ({posCounts[pk] || 0})
          </button>
        ))}
      </div>

      {/* Team-building scoreboard: with a division selected, show each
          team's size and position split plus who is still unassigned */}
      {divFilter && loaded && (() => {
        const paidDiv = rows.filter(r => isPaid(r) && divisionOf(r.birth_year) === divFilter);
        if (paidDiv.length === 0) return null;
        const g: Record<string, { n: number; F: number; D: number; G: number }> = {};
        let un = 0;
        for (const r of paidDiv) {
          const t = r.assigned_team;
          if (!t) { un++; continue; }
          const a = (g[t] = g[t] || { n: 0, F: 0, D: 0, G: 0 });
          a.n++;
          const pk = posOf(r.position);
          if (pk === 'F' || pk === 'D' || pk === 'G') (a as any)[pk]++;
        }
        return (
          <div className="flex flex-wrap items-center gap-2 mb-4 -mt-1">
            <span className="text-[11px] font-bold text-[#86868b] uppercase tracking-widest">{divFilter} teams</span>
            {Object.entries(g).sort((a, b) => a[0].localeCompare(b[0])).map(([t, a]) => (
              <span key={t} className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-[#f0f7ff] text-[#0a6ebd] border border-[#bfe0f5]">
                {t}: {a.n}<span className="font-semibold text-[#6e9fc0]"> · F{a.F} D{a.D} G{a.G}</span>
              </span>
            ))}
            {un > 0 && (
              <span className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                Unassigned: {un}
              </span>
            )}
            {Object.keys(g).length === 0 && (
              <span className="text-[11px] text-[#86868b] font-semibold">no teams yet - use the Team dropdown on any paid player to start one</span>
            )}
          </div>
        );
      })()}

      {loaded && loadError && allRows.length > 0 && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5">
          <p className="text-xs text-amber-800">
            Could not refresh from the server - showing the saved copy{cachedAt ? ` from ${ctTime(cachedAt)}` : ''}.
            {loadErrorDetail ? <span className="text-amber-600"> ({loadErrorDetail})</span> : null}
          </p>
          <button onClick={() => load()} className="shrink-0 px-4 py-1.5 rounded-lg bg-[#003e79] text-white text-xs font-semibold hover:bg-[#00325f]">Retry</button>
        </div>
      )}
      {!loaded ? (
        <div className="flex justify-center py-12"><div className="animate-spin rounded-full h-10 w-10 border-b-2 border-[#003e79]" /></div>
      ) : loadError && allRows.length === 0 ? (
        <div className="bg-white rounded-2xl shadow-sm border border-[#e8e8ed] p-10 text-center">
          <p className="text-sm text-[#86868b] mb-4">Could not reach the server - the registrations are safe, they just did not load.{loadErrorDetail ? ` (${loadErrorDetail})` : ''}</p>
          <button onClick={() => { setLoaded(false); load(); }} className="px-5 py-2.5 rounded-xl bg-[#003e79] text-white text-sm font-semibold hover:bg-[#00325f]">Try again</button>
        </div>
      ) : visible.length === 0 ? (
        <div className="bg-white rounded-2xl shadow-sm border border-[#e8e8ed] p-10 text-center text-sm text-[#86868b]">
          {rows.length === 0 ? 'No invite requests yet.' : divFilter ? `No ${divFilter} players with that status.` : 'Nothing with that status.'}
        </div>
      ) : (
        <>
        <Ic.Legend />
        <div className="bg-white rounded-2xl shadow-sm border border-[#e8e8ed] overflow-x-auto">
          <table className="w-full text-sm" style={{ fontVariantNumeric: 'tabular-nums' }}>
            <thead>
              <tr className="border-b border-[#e8e8ed] bg-[#f8f8fa] text-left">
                <th className="px-4 py-2.5 text-[11px] font-bold text-[#86868b] uppercase">Player</th>
                <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase hidden sm:table-cell">Year</th>
                <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase hidden sm:table-cell">Division</th>
                <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase text-center">Paid</th>
                <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase text-center">In</th>
                <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase text-center">Star</th>
                <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase text-center">Sizes</th>
                <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase hidden sm:table-cell">Team</th>
                <th className="px-4 py-2.5 text-[11px] font-bold text-[#86868b] uppercase text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {shownRows.map((r) => {
                const st = String(r.status);
                const paid = r.amount_paid_cents || 0;
                const isIn = st === 'approved' && paid > 0;
                const isOpen = openRow === r.id;
                const chip = chipFor(r);
                const chi = chicagoChip(r);
                return (
                <React.Fragment key={r.id}>
                <tr onClick={() => setOpenRow(isOpen ? null : r.id)}
                  className={`border-b border-[#f5f5f7] cursor-pointer transition ${isOpen ? 'bg-[#f0f7ff]' : isIn ? 'bg-emerald-50/40 hover:bg-emerald-50' : 'hover:bg-[#fafafa]'}`}>
                  <td className="px-4 py-2.5">
                    <p className="font-semibold text-[#1d1d1f] leading-tight">{r.player_name}{r.jersey_number ? ` #${r.jersey_number}` : ''}</p>
                    <p className="text-[11px] text-[#86868b] truncate max-w-[240px]">{r.team_name}</p>
                    {chi && (
                      <span className={`inline-block mt-0.5 text-[9px] font-bold border rounded-full px-1.5 py-0.5 tracking-wide ${chi.cls}`}>{chi.label}</span>
                    )}
                    {st === 'invite_requested' && (() => {
                      const cs = capStatus(r);
                      return cs?.full ? (
                        <span className="inline-block mt-0.5 text-[9px] font-bold border rounded-full px-1.5 py-0.5 tracking-wide bg-red-50 text-red-600 border-red-200"
                          title={`${cs.held} paid ${cs.posWord}s against a cap of ${cs.cap} - an invite code would go over the cap`}>
                          {cs.div.toUpperCase()} {cs.posWord.toUpperCase()}S FULL - {cs.held}/{cs.cap} PAID
                        </span>
                      ) : null;
                    })()}
                  </td>
                  <td className="px-2 py-2.5 text-[#6e6e73] hidden sm:table-cell">{String(r.birth_year || '').trim() || '-'}</td>
                  <td className="px-2 py-2.5 text-[#6e6e73] hidden sm:table-cell whitespace-nowrap">
                    {(r.age_level || divisionOf(r.birth_year)) === 'Unknown' ? '-' : (r.age_level || divisionOf(r.birth_year))}
                    {posOf(r.position) !== '?' && <span className="text-[#86868b]"> · {posOf(r.position)}</span>}
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    {st === 'refunded' ? <Ic.X title={`Refunded $${(paid / 100).toLocaleString()}`} />
                      : paid >= 55000 ? <Ic.Check title="Paid in full" />
                      : paid > 0 ? <Ic.Dollar title={`$${((55000 - paid) / 100).toLocaleString()} balance due`} />
                      : st === 'pending_payment' ? <Ic.X title="Checkout abandoned" />
                      : <Ic.Dash title="No payment - invite request" />}
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    {st === 'approved' ? <Ic.Check title="Approved - they are in" />
                      : st === 'pending' ? <Ic.Clock title="Paid - needs your approval" />
                      : st === 'invite_approved' ? <Ic.Mail title="Code sent - not registered yet" />
                      : st === 'invite_requested' ? <Ic.Clock title="Invite request - needs review" />
                      : st === 'goalie_waitlist' ? <Ic.Clock title="Position waitlist - waiting for a spot to open" />
                      : st === 'waitlist' ? <Ic.Clock title="Sold-out waitlist - first in line for the second location" />
                      : (st === 'denied' || st === 'invite_denied') ? <Ic.X title="Denied" />
                      : st === 'refunded' ? <Ic.X title="Refunded - no longer in" />
                      : <Ic.Dash title="Not in" />}
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    {r.star_verified ? <Ic.Check title="Star verified on a scoresheet" />
                      : (fromRequest(r) || fromWaitlist(r)) && r.invite_code ? <Ic.Key title={`Invite code ${r.invite_code}`} />
                      : fromWaitlist(r) ? <Ic.Circle title="Goalie waitlist - no code yet" />
                      : fromRequest(r) ? <Ic.Circle title="Invite request - no code yet" />
                      : <Ic.Alert title="Star not found on scoresheets" />}
                  </td>
                  <td className="px-2 py-2.5 text-center">
                    {st === 'refunded' ? <Ic.Dash title="Refunded" />
                      : paid > 0
                      ? (r.jersey_size && r.tee_size ? <Ic.Check title={`Jersey ${r.jersey_size} - Tee ${r.tee_size}`} />
                        : <Ic.Clock title="Waiting on sizes" />)
                      : <Ic.Dash title="Sizes collected after payment" />}
                  </td>
                  <td className="px-2 py-2.5 hidden sm:table-cell" onClick={e => e.stopPropagation()}>
                    {isPaid(r) ? (
                      <select value={r.assigned_team || ''} disabled={busy === r.id}
                        onChange={e => {
                          const v = e.target.value;
                          if (v === '__new__') {
                            const name = window.prompt(`New ${divisionOf(r.birth_year)} team name:`);
                            if (name && name.trim()) assignTeam(r.id, name.trim());
                            e.target.value = r.assigned_team || '';
                          } else assignTeam(r.id, v || null);
                        }}
                        className={`border rounded-lg px-1.5 py-1 text-[11px] font-bold bg-white max-w-[130px] outline-none ${r.assigned_team ? 'border-[#bfe0f5] text-[#0a6ebd]' : 'border-[#e0e0e5] text-[#86868b]'}`}>
                        <option value="">No team</option>
                        {(teamsByDiv[divisionOf(r.birth_year)] || []).map(t => <option key={t} value={t}>{t}</option>)}
                        <option value="__new__">+ New team...</option>
                      </select>
                    ) : <span className="text-[#d2d2d7] text-xs">-</span>}
                  </td>
                  <td className="px-4 py-2.5 text-right whitespace-nowrap" onClick={e => e.stopPropagation()}>
                    {st === 'pending' && (<>
                      <button onClick={() => setStatus(r.id, 'approved')} disabled={busy === r.id}
                        className="px-3 py-1.5 rounded-lg bg-green-600 text-white text-[11px] font-bold hover:bg-green-700 transition disabled:opacity-50 mr-1.5">
                        Approve + Email
                      </button>
                      <button onClick={() => setStatus(r.id, 'denied')} disabled={busy === r.id}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-red-200 text-red-600 text-[11px] font-bold hover:bg-red-50 transition disabled:opacity-50">
                        Deny
                      </button>
                    </>)}
                    {st === 'invite_requested' && (<>
                      <button onClick={() => sendCodeGuard(r)} disabled={busy === r.id}
                        className="px-3 py-1.5 rounded-lg bg-green-600 text-white text-[11px] font-bold hover:bg-green-700 transition disabled:opacity-50 mr-1.5">
                        Send Code
                      </button>
                      {capStatus(r)?.full && (
                        <button onClick={() => setStatus(r.id, 'goalie_waitlist')} disabled={busy === r.id}
                          title={`Position at cap: puts ${r.player_name} on the ${posWordOf(r.position)} waitlist and emails the family - send the code from the Waitlist tab when a spot opens`}
                          className="px-2.5 py-1.5 rounded-lg bg-orange-500 text-white text-[11px] font-bold hover:bg-orange-600 transition disabled:opacity-50 mr-1.5">
                          Waitlist
                        </button>
                      )}
                      <button onClick={() => setStatus(r.id, 'invite_denied')} disabled={busy === r.id}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-red-200 text-red-600 text-[11px] font-bold hover:bg-red-50 transition disabled:opacity-50">
                        Deny
                      </button>
                    </>)}
                    {st === 'goalie_waitlist' && (<>
                      <button onClick={() => sendCodeGuard(r)} disabled={busy === r.id}
                        className="px-3 py-1.5 rounded-lg bg-green-600 text-white text-[11px] font-bold hover:bg-green-700 transition disabled:opacity-50 mr-1.5">
                        Spot Opened + Send Code
                      </button>
                      <button onClick={() => setStatus(r.id, 'invite_denied')} disabled={busy === r.id}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-red-200 text-red-600 text-[11px] font-bold hover:bg-red-50 transition disabled:opacity-50">
                        Remove
                      </button>
                    </>)}
                    {st === 'waitlist' && !r.chicago_invite_sent_at && (
                      <button onClick={() => inviteToChicago(r)} disabled={chicagoBusy === r.id}
                        className="px-3 py-1.5 rounded-lg bg-[#003e79] text-white text-[11px] font-bold hover:bg-[#00315f] transition disabled:opacity-50 mr-1.5">
                        {chicagoBusy === r.id ? 'Sending...' : 'Invite to Chicago'}
                      </button>
                    )}
                    {!['pending', 'invite_requested', 'goalie_waitlist'].includes(st) && (
                      <button onClick={() => setOpenRow(isOpen ? null : r.id)}
                        className="px-3 py-1.5 rounded-lg text-[11px] font-bold text-[#6e6e73] bg-[#f5f5f7] hover:bg-[#e8e8ed] hover:text-[#1d1d1f] transition">
                        {isOpen ? 'Close' : 'Details'}
                      </button>
                    )}
                  </td>
                </tr>
                {isOpen && (
                <tr className="border-b border-[#f0f0f3] bg-[#fafbfc]">
                  <td colSpan={8} className="px-5 py-4">
                    {editRow === r.id ? (
                      <div className="w-full">
                        <p className="text-[11px] font-bold text-[#86868b] uppercase tracking-widest mb-2">Edit registration - {r.player_name}</p>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 max-w-3xl">
                          {([['player_name', 'Player name'], ['birth_year', 'Birth year'], ['team_name', 'Team'], ['parent_name', 'Parent name'], ['email', 'Parent email'], ['phone', 'Phone'], ['jersey_name', 'Name on jersey'], ['jersey_number_request', 'Jersey #'], ['jersey_size', 'Jersey size'], ['tee_size', 'Tee size']] as const).map(([k, label]) => (
                            <label key={k} className="block">
                              <span className="block text-[10px] font-bold text-[#86868b] uppercase tracking-wide mb-0.5">{label}</span>
                              <input value={editForm[k] || ''} onChange={e => setEditForm((f: any) => ({ ...f, [k]: e.target.value }))}
                                className="w-full border border-[#e0e0e5] rounded-lg px-2.5 py-1.5 text-sm bg-white focus:ring-2 focus:ring-[#003e79]/20 outline-none" />
                            </label>
                          ))}
                          <label className="block">
                            <span className="block text-[10px] font-bold text-[#86868b] uppercase tracking-wide mb-0.5">Position</span>
                            <select value={editForm.position || ''} onChange={e => setEditForm((f: any) => ({ ...f, position: e.target.value }))}
                              className="w-full border border-[#e0e0e5] rounded-lg px-2 py-1.5 text-sm bg-white focus:ring-2 focus:ring-[#003e79]/20 outline-none">
                              {!['Forward', 'Defense', 'Goalie', ''].includes(editForm.position || '') && <option value={editForm.position}>{editForm.position}</option>}
                              <option value="">-</option>
                              <option value="Forward">Forward</option>
                              <option value="Defense">Defense</option>
                              <option value="Goalie">Goalie</option>
                            </select>
                          </label>
                        </div>
                        <div className="flex items-center gap-2 mt-3">
                          <button onClick={() => saveEdit(r.id)} disabled={editBusy}
                            className="px-4 py-1.5 rounded-lg bg-[#003e79] text-white text-[11px] font-bold hover:bg-[#00315f] transition disabled:opacity-50">
                            Save changes
                          </button>
                          <button onClick={() => setEditRow(null)} disabled={editBusy}
                            className="px-3 py-1.5 rounded-lg bg-white border border-[#e8e8ed] text-[#6e6e73] text-[11px] font-bold hover:border-[#003e79]/40 transition disabled:opacity-50">
                            Cancel
                          </button>
                          {editMsg && <span className="text-xs font-semibold text-red-600">{editMsg}</span>}
                        </div>
                        <p className="text-[11px] text-[#86868b] mt-2">Saves straight to the registration - no emails go out. Jersey sizes use the manufacturer codes - &quot;YM-42&quot;, &quot;AL-52&quot;, goalie cut &quot;GC-48&quot;.</p>
                      </div>
                    ) : (
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="space-y-1.5 text-sm min-w-[240px]">
                        <span className={`inline-block text-[11px] font-bold border rounded-full px-2.5 py-0.5 uppercase ${chip.cls}`}>{chip.label}</span>
                        {chi && (
                          <span className={`inline-block ml-1.5 text-[11px] font-bold border rounded-full px-2.5 py-0.5 uppercase ${chi.cls}`}>{chi.label}</span>
                        )}
                        <p className="text-[#3d3d3d]">{r.team_name}{r.birth_year ? ` · ${r.birth_year}` : ''}{r.position ? ` · ${r.position}` : ''}</p>
                        {clubEdit === r.id ? (
                          <span className="flex items-center gap-1.5">
                            <input value={clubVal} onChange={(e) => setClubVal(e.target.value)} placeholder="Exact club team"
                              className="border border-[#c7c7cc] rounded-lg px-2 py-1 text-xs w-56 focus:outline-none focus:border-[#003e79]" autoFocus
                              onKeyDown={(e) => { if (e.key === 'Enter') saveClubTeam(r); if (e.key === 'Escape') setClubEdit(null); }} />
                            <button onClick={() => saveClubTeam(r)} disabled={busyRow === r.id} className="text-[11px] font-bold text-white bg-[#003e79] rounded-lg px-2.5 py-1 disabled:opacity-50">Save</button>
                            <button onClick={() => setClubEdit(null)} className="text-[11px] font-bold text-[#6e6e73]">Cancel</button>
                          </span>
                        ) : (
                          <p className="text-xs">
                            <span className="text-[#6e6e73]">Club team: </span>
                            {r.club_team
                              ? <b className="text-[#0a6ebd]">{r.club_team}</b>
                              : <span className="text-amber-600 font-semibold">not matched yet</span>}
                            {r.club_team && r.club_team_source && r.club_team_source !== 'manual' && (
                              <span className="text-[#86868b]"> · {r.club_team_source === 'scoresheet' ? 'from their event scoresheet' : r.club_team_source === 'scoresheet-other-event' ? 'from another event scoresheet' : 'from club roster'}</span>
                            )}
                            {r.club_team_source === 'manual' && <span className="text-[#86868b]"> · entered by staff</span>}
                            <button onClick={() => { setClubEdit(r.id); setClubVal(r.club_team || ''); }}
                              className="ml-2 text-[11px] font-bold text-[#0077b0] underline underline-offset-2">edit</button>
                          </p>
                        )}
                        {(r.jersey_size || r.tee_size || r.jersey_number_request || r.jersey_name) ? (
                          <p className="text-xs font-semibold text-[#0a6ebd]">
                            On the jersey: {(r.jersey_name || '(no name)')}{r.jersey_number_request ? ` #${r.jersey_number_request}` : ''} · {r.jersey_size ? `Jersey ${r.jersey_size}` : 'Jersey size missing'} · {r.tee_size ? `Tee ${r.tee_size}` : 'Tee size missing'}
                          </p>
                        ) : ((r.amount_paid_cents || 0) > 0 && <p className="text-xs font-semibold text-amber-600">Sizes not submitted yet</p>)}
                        {fromWaitlist(r)
                          ? <p className="text-xs text-orange-700 font-semibold">Joined the goalie waitlist{r.invite_code ? <> · code <b className="tracking-widest">{r.invite_code}</b></> : ''}{isIn ? ' · now registered' : ''}</p>
                          : fromRequest(r)
                          ? <p className="text-xs text-[#0077b0] font-semibold">Came in as an invite request{r.invite_code ? <> · code <b className="tracking-widest">{r.invite_code}</b></> : ''}{isIn ? ' · now registered' : ''}</p>
                          : <p className="text-xs text-[#6e6e73]">Star earned at: <b>{r.star_event_name || r.star_event_id}</b></p>}
                        {r.notes && String(r.notes).startsWith('Invite request') && (
                          <p className="text-xs text-[#3d3d3d] italic">{String(r.notes).replace('Invite request: ', '').replace('Invite request (no star)', '')}</p>
                        )}
                        <p className="text-xs text-[#6e6e73]">{r.parent_name} · {r.email}{r.phone ? ` · ${r.phone}` : ''}</p>
                        <p className="text-[11px] text-[#86868b]">Requested {ctTime(r.created_at) || '-'}{r.paid_at ? <> · paid {ctTime(r.paid_at)}</> : ''}</p>
                        {(!!r.paid_at || ['approved', 'pending'].includes(st)) && (
                          <a href={`https://uht.chad-157.workers.dev/api/lights-out/share/${r.id}.png`} target="_blank" rel="noreferrer"
                            className="inline-block text-xs text-[#0077b0] font-semibold underline underline-offset-2">
                            View social graphic
                          </a>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2 shrink-0">
                        {(st === 'waitlist' || st === 'goalie_waitlist') && r.chicago_invite_sent_at !== 'skipped-unsubscribed' && (
                          <button onClick={() => inviteToChicago(r, !!r.chicago_invite_sent_at)} disabled={chicagoBusy === r.id}
                            className="px-3 py-1.5 rounded-lg bg-[#003e79] text-white text-[11px] font-bold hover:bg-[#00315f] transition disabled:opacity-50">
                            {chicagoBusy === r.id ? 'Sending...' : r.chicago_invite_sent_at ? 'Resend Chicago invite' : 'Invite to Chicago'}
                          </button>
                        )}
                        <button onClick={() => startEdit(r)}
                          className="px-3 py-1.5 rounded-lg bg-white border border-[#003e79] text-[#003e79] text-[11px] font-bold hover:bg-[#f0f7ff] transition">
                          Edit details
                        </button>
                        <button onClick={() => switchCity(r)} disabled={chicagoBusy === r.id}
                          className="px-3 py-1.5 rounded-lg bg-white border border-[#0077b0] text-[#0077b0] text-[11px] font-bold hover:bg-[#f0fbff] transition disabled:opacity-50">
                          {chicagoBusy === r.id ? 'Moving...' : `Move to ${(r.location || 'stl') === 'chicago' ? 'St. Louis' : 'Chicago'}`}
                        </button>
                        {(r.amount_paid_cents || 0) > 0 && st !== 'refunded' && (
                          <button onClick={() => refundRow(r)} disabled={busy === r.id}
                            className="px-3 py-1.5 rounded-lg bg-white border border-red-200 text-red-600 text-[11px] font-bold hover:bg-red-50 transition disabled:opacity-50">
                            Refund ${((r.amount_paid_cents || 0) / 100).toLocaleString()}
                          </button>
                        )}
                        {st === 'approved' && (<>
                          <button onClick={() => setStatus(r.id, 'denied')} disabled={busy === r.id}
                            className="px-3 py-1.5 rounded-lg bg-white border border-red-200 text-red-600 text-[11px] font-bold hover:bg-red-50 transition disabled:opacity-50">
                            Deny
                          </button>
                          <button onClick={() => setStatus(r.id, 'pending')} disabled={busy === r.id}
                            className="px-3 py-1.5 rounded-lg bg-white border border-[#e8e8ed] text-[#6e6e73] text-[11px] font-bold hover:border-[#003e79]/40 transition disabled:opacity-50">
                            Back to Pending
                          </button>
                        </>)}
                        {st === 'denied' && (
                          <button onClick={() => setStatus(r.id, 'pending')} disabled={busy === r.id}
                            className="px-3 py-1.5 rounded-lg bg-white border border-[#e8e8ed] text-[#6e6e73] text-[11px] font-bold hover:border-[#003e79]/40 transition disabled:opacity-50">
                            Back to Pending
                          </button>
                        )}
                        {st === 'invite_approved' && (
                          <button onClick={() => setStatus(r.id, 'invite_denied')} disabled={busy === r.id}
                            className="px-3 py-1.5 rounded-lg bg-white border border-red-200 text-red-600 text-[11px] font-bold hover:bg-red-50 transition disabled:opacity-50">
                            Pull the code
                          </button>
                        )}
                        {st === 'invite_denied' && (
                          <button onClick={() => setStatus(r.id, fromWaitlist(r) ? 'goalie_waitlist' : 'invite_requested')} disabled={busy === r.id}
                            className="px-3 py-1.5 rounded-lg bg-white border border-[#e8e8ed] text-[#6e6e73] text-[11px] font-bold hover:border-[#003e79]/40 transition disabled:opacity-50">
                            {fromWaitlist(r) ? 'Back to waitlist' : 'Back to review'}
                          </button>
                        )}
                        {st === 'invite_approved' && fromWaitlist(r) && (
                          <span className="text-[11px] text-[#86868b] self-center">Code sent off the goalie waitlist</span>
                        )}
                      </div>
                    </div>
                    )}
                  </td>
                </tr>
                )}
                </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {visible.length > shownRows.length && (
          <div className="text-center mt-3">
            <button onClick={() => setShowAll(true)}
              className="px-5 py-2 rounded-full text-sm font-bold border border-[#003e79] text-[#003e79] bg-white hover:bg-[#f0f7ff] transition">
              Show all {visible.length.toLocaleString()} players ({(visible.length - shownRows.length).toLocaleString()} more)
            </button>
            <p className="text-[11px] text-[#86868b] mt-1.5">Showing the first {ROW_CAP} - search and the filter pills always look through everyone.</p>
          </div>
        )}
        </>
      )}
      </>}

      {/* ============ TEAMS TAB - build balanced rosters per division ============ */}
      {/* GLOBAL WAITLIST - one list across both cities (Chad, 12/8/26).
          A family drops off automatically the moment any registration of
          theirs (either city, matched by email) is paid or approved. */}
      {tab === 'waitlist' && loaded && (() => {
        const registeredEmails = new Set<string>();
        for (const r of allRows) {
          if ((r.paid_at || r.status === 'approved' || r.status === 'pending') && r.email) registeredEmails.add(String(r.email).toLowerCase());
        }
        const isWait = (r: any) => r.status === 'waitlist' || r.status === 'goalie_waitlist';
        const allWait = allRows.filter(isWait);
        const removed = allWait.filter(r => registeredEmails.has(String(r.email || '').toLowerCase()));
        const needleW = wq.trim().toLowerCase();
        const divOfRow = (r: any) => (r.age_level as string) || divisionOf(r.birth_year) || 'Unknown';
        const stillWaiting = allWait.filter(r => !registeredEmails.has(String(r.email || '').toLowerCase()));
        // Division pills with live counts - fill a division as spots open
        const divCounts: Record<string, number> = {};
        for (const r of stillWaiting) divCounts[divOfRow(r)] = (divCounts[divOfRow(r)] || 0) + 1;
        const divOrder = ['Mite', 'Squirt', 'Pee Wee', 'Bantam', 'Midget', 'Unknown'].filter(d => divCounts[d]);
        const waiting = stillWaiting
          .filter(r => !wdiv || divOfRow(r) === wdiv)
          .filter(r => !needleW || `${r.player_name || ''} ${r.parent_name || ''} ${r.email || ''} ${r.team_name || ''}`.toLowerCase().includes(needleW))
          .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
        return (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div>
                <p className="text-sm text-[#6e6e73]">
                  <b className="text-[#1d1d1f]">{waiting.length}</b>{wdiv ? ` ${wdiv}` : ''} waiting across both cities, first in line first.
                  {removed.length > 0 && <> <b className="text-[#1d7a3e]">{removed.length}</b> registered and came off the list automatically.</>}
                </p>
              </div>
              <input value={wq} onChange={(e) => setWq(e.target.value)} placeholder="Search player, parent, email..."
                className="px-4 py-2 rounded-xl border border-[#e8e8ed] text-sm w-64 focus:outline-none focus:border-[#003e79]" />
            </div>
            <div className="flex flex-wrap gap-2 mb-4">
              <button onClick={() => setWdiv(null)}
                className={`px-4 py-1.5 rounded-full text-sm font-semibold border transition ${!wdiv ? 'bg-[#003e79] text-white border-[#003e79]' : 'bg-white text-[#3d3d3d] border-[#e8e8ed] hover:border-[#003e79]/40'}`}>
                All ({stillWaiting.length})
              </button>
              {divOrder.map(d => (
                <button key={d} onClick={() => setWdiv(wdiv === d ? null : d)}
                  className={`px-4 py-1.5 rounded-full text-sm font-semibold border transition ${wdiv === d ? 'bg-[#003e79] text-white border-[#003e79]' : 'bg-white text-[#3d3d3d] border-[#e8e8ed] hover:border-[#003e79]/40'}`}>
                  {d} ({divCounts[d]})
                </button>
              ))}
            </div>
            {waiting.length === 0 ? (
              <p className="text-sm text-[#6e6e73] py-10 text-center">Nobody is waiting right now{removed.length ? ' - everyone who was here has registered' : ''}.</p>
            ) : (
              <div className="bg-white rounded-2xl border border-[#e8e8ed] overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-[#f8f8fa] text-left text-[11px] uppercase tracking-wide text-[#86868b]">
                      <th className="px-4 py-2.5">#</th>
                      <th className="px-4 py-2.5">Player</th>
                      <th className="px-4 py-2.5">Division</th>
                      <th className="px-4 py-2.5">Parent / contact</th>
                      <th className="px-4 py-2.5">Type</th>
                      <th className="px-4 py-2.5">Joined</th>
                      <th className="px-4 py-2.5 text-right">Invite</th>
                    </tr>
                  </thead>
                  <tbody>
                    {waiting.map((r: any, i: number) => {
                      const div = (r.age_level as string) || divisionOf(r.birth_year) || '';
                      return (
                        <tr key={r.id} className="border-t border-[#f0f0f2] align-top">
                          <td className="px-4 py-3 text-[#86868b]">{i + 1}</td>
                          <td className="px-4 py-3">
                            <span className="font-semibold text-[#1d1d1f]">{r.player_name || '-'}</span>
                            {r.team_name && <span className="block text-[12px] text-[#6e6e73]">{r.team_name}</span>}
                          </td>
                          <td className="px-4 py-3 text-[#1d1d1f]">
                            {div ? div[0].toUpperCase() + div.slice(1) : '-'}
                            {r.birth_year && <span className="block text-[12px] text-[#6e6e73]">{r.birth_year}{r.position ? ` · ${r.position}` : ''}</span>}
                            {!r.birth_year && r.position && <span className="block text-[12px] text-[#6e6e73]">{r.position}</span>}
                          </td>
                          <td className="px-4 py-3">
                            <span className="text-[#1d1d1f]">{r.parent_name || '-'}</span>
                            <span className="block text-[12px] text-[#6e6e73]">{r.email || 'no email'}{r.phone ? ` · ${r.phone}` : ''}</span>
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            {r.status === 'goalie_waitlist' ? (() => {
                              const cs = capStatus(r);
                              return (
                                <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border ${cs && !cs.full ? 'bg-green-50 text-green-700 border-green-200' : 'bg-orange-50 text-orange-700 border-orange-200'}`}
                                  title={cs ? `${cs.held} paid ${cs.posWord}s of ${cs.cap}` : undefined}>
                                  {posWordOf(r.position).toUpperCase()}{cs ? ` ${cs.held}/${cs.cap}` : ''}{cs && !cs.full ? ' - SPOT OPEN' : ''}
                                </span>
                              );
                            })() : (
                            <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border bg-[#f0f7ff] text-[#0a6ebd] border-[#bfe0f5]">
                              SOLD OUT
                            </span>
                            )}
                            <span className="block text-[11px] text-[#86868b] mt-0.5">from {(r.location || 'stl') === 'chicago' ? 'Chicago' : 'St. Louis'}</span>
                          </td>
                          <td className="px-4 py-3 text-[12px] text-[#6e6e73] whitespace-nowrap">{ctDate(r.created_at) || '-'}</td>
                          <td className="px-4 py-3">
                            <div className="flex flex-col items-end gap-1.5 whitespace-nowrap">
                            {r.status === 'goalie_waitlist' && (
                              <button onClick={() => sendCodeGuard(r)} disabled={busy === r.id || !r.email}
                                title={`Emails ${r.parent_name || 'the family'} a single-use invite code - the spot is claimed when they pay`}
                                className="px-3 py-1.5 rounded-lg text-[11px] font-bold bg-green-600 text-white border border-green-600 hover:bg-green-700 transition disabled:opacity-40">
                                Spot opened - Send invite code
                              </button>
                            )}
                            <button onClick={() => inviteToStl(r, !!r.stl_invite_sent_at)} disabled={chicagoBusy === r.id || !r.email}
                              className={`px-3 py-1.5 rounded-lg text-[11px] font-bold border transition disabled:opacity-40 ${r.stl_invite_sent_at ? 'bg-white text-[#86868b] border-[#e8e8ed] hover:border-[#003e79]/40' : 'bg-[#003e79] text-white border-[#003e79] hover:brightness-110'}`}>
                              {r.stl_invite_sent_at ? `Resend St. Louis (sent ${ctDate(r.stl_invite_sent_at)})` : 'Invite to St. Louis'}
                            </button>
                            <button onClick={() => inviteToChicago(r, !!(r.chicago_invite_sent_at && r.chicago_invite_sent_at !== 'skipped-unsubscribed'))} disabled={chicagoBusy === r.id || !r.email}
                              className={`px-3 py-1.5 rounded-lg text-[11px] font-bold border transition disabled:opacity-40 ${r.chicago_invite_sent_at && r.chicago_invite_sent_at !== 'skipped-unsubscribed' ? 'bg-white text-[#86868b] border-[#e8e8ed] hover:border-[#0077b0]/40' : 'bg-[#0077b0] text-white border-[#0077b0] hover:brightness-110'}`}>
                              {r.chicago_invite_sent_at && r.chicago_invite_sent_at !== 'skipped-unsubscribed' ? `Resend Chicago (sent ${ctDate(r.chicago_invite_sent_at)})` : 'Invite to Chicago'}
                            </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })()}

      {tab === 'teams' && loaded && (() => {
        const paid = rows.filter((r: any) => isPaid(r));
        if (paid.length === 0) return <div className="bg-white rounded-2xl shadow-sm border border-[#e8e8ed] p-10 text-center text-sm text-[#86868b]">No paid registrations yet.</div>;
        const ORDER = ['Mite', 'Squirt', 'Pee Wee', 'Bantam', 'Midget', 'Unknown'];
        const byDiv: Record<string, any[]> = {};
        for (const r of paid) { const d = divisionOf(r.birth_year); (byDiv[d] = byDiv[d] || []).push(r); }
        const divs = ORDER.filter(d => byDiv[d]);
        const sel = teamDiv && byDiv[teamDiv] ? teamDiv : divs[0];
        const players = [...(byDiv[sel] || [])].sort((a, b) => String(a.player_name).localeCompare(String(b.player_name)));
        const teams: Record<string, any[]> = {};
        const unassigned: any[] = [];
        for (const r of players) { if (r.assigned_team) (teams[r.assigned_team] = teams[r.assigned_team] || []).push(r); else unassigned.push(r); }
        const teamNames = Object.keys(teams).sort();
        const posSplit = (list: any[]) => {
          const c: Record<string, number> = { F: 0, D: 0, G: 0 };
          for (const r of list) { const k = posOf(r.position); if (c[k] !== undefined) c[k]++; }
          return c;
        };
        const newTeam = (playerId: string) => {
          const name = window.prompt(`New ${sel} team name (e.g. ${sel} Neon, Team Glow...)`);
          if (name && name.trim()) assignTeam(playerId, name.trim());
        };
        return (
          <div>
            <div className="flex flex-wrap items-center gap-2 mb-4">
              {divs.map(d => (
                <button key={d} onClick={() => setTeamDiv(d)}
                  className={`px-4 py-1.5 rounded-full text-sm font-semibold border transition ${sel === d ? 'bg-[#003e79] text-white border-[#003e79]' : 'bg-white text-[#3d3d3d] border-[#e8e8ed] hover:border-[#003e79]/40'}`}>
                  {d} ({(byDiv[d] || []).length})
                </button>
              ))}
              <button onClick={scanClubTeams} disabled={busyRow === 'club-scan'}
                className="ml-auto px-4 py-1.5 rounded-full text-sm font-semibold border border-[#0077b0] text-[#0077b0] bg-white hover:bg-[#f0fbff] transition disabled:opacity-50">
                {busyRow === 'club-scan' ? 'Matching...' : 'Match club teams'}
              </button>
            </div>
            <p className="text-[11px] text-[#86868b] -mt-2 mb-4">The blue line under each player is their club team, matched from our scoresheets and rosters - spread the strong clubs around. Fix any under the player on the Registrations tab.</p>
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {teamNames.map(t => {
                const list = teams[t];
                const ps = posSplit(list);
                return (
                  <div key={t} className="bg-white rounded-2xl shadow-sm border border-[#e8e8ed] overflow-hidden">
                    <div className="px-4 py-2.5 bg-[#f0f7ff] border-b border-[#bfe0f5] flex items-baseline justify-between gap-2">
                      <p className="text-sm font-black text-[#003e79]">{t}</p>
                      <p className="text-[11px] font-bold text-[#0a6ebd]">{list.length} · F{ps.F} D{ps.D} G{ps.G}</p>
                    </div>
                    <div className="px-4 py-2">
                      {list.map((r: any) => (
                        <div key={r.id} className="flex items-center justify-between gap-2 py-1 border-b border-[#f8f8fa] last:border-0">
                          <p className="text-[13px] font-semibold text-[#1d1d1f]">
                            {r.player_name}
                            <span className="text-[11px] font-bold text-[#86868b] ml-1.5">{posOf(r.position)}{r.birth_year ? ` · ${r.birth_year}` : ''}</span>
                            {r.club_team && <span className="block text-[11px] font-semibold text-[#0a6ebd]">{r.club_team}</span>}
                          </p>
                          <button onClick={() => assignTeam(r.id, null)} title="Remove from team"
                            className="w-5 h-5 rounded-full bg-[#f0f0f2] text-[#6e6e73] text-[11px] font-bold leading-none hover:bg-red-100 hover:text-red-600 shrink-0">×</button>
                        </div>
                      ))}
                      {unassigned.length > 0 && (
                        <select value="" onChange={e => { if (e.target.value) assignTeam(e.target.value, t); }}
                          className="w-full mt-1.5 mb-1 border border-dashed border-[#c7c7cc] rounded-lg px-2 py-1.5 text-xs text-[#6e6e73] bg-[#fafafa]">
                          <option value="">+ Add a player...</option>
                          {unassigned.map((r: any) => <option key={r.id} value={r.id}>{r.player_name} ({posOf(r.position)}{r.birth_year ? ` · ${r.birth_year}` : ''})</option>)}
                        </select>
                      )}
                    </div>
                  </div>
                );
              })}
              <div className="bg-white rounded-2xl shadow-sm border border-amber-200 overflow-hidden">
                <div className="px-4 py-2.5 bg-amber-50 border-b border-amber-200 flex items-baseline justify-between gap-2">
                  <p className="text-sm font-black text-amber-700">Unassigned</p>
                  <p className="text-[11px] font-bold text-amber-700">{unassigned.length}{(() => { const ps = posSplit(unassigned); return ` · F${ps.F} D${ps.D} G${ps.G}`; })()}</p>
                </div>
                <div className="px-4 py-2">
                  {unassigned.length === 0 && <p className="text-xs text-[#86868b] py-2">Everyone in {sel} has a team.</p>}
                  {unassigned.map((r: any) => (
                    <div key={r.id} className="flex items-center justify-between gap-2 py-1 border-b border-[#f8f8fa] last:border-0">
                      <p className="text-[13px] font-semibold text-[#1d1d1f]">
                        {r.player_name}
                        <span className="text-[11px] font-bold text-[#86868b] ml-1.5">{posOf(r.position)}{r.birth_year ? ` · ${r.birth_year}` : ''}</span>
                        {r.club_team && <span className="block text-[11px] font-semibold text-[#0a6ebd]">{r.club_team}</span>}
                      </p>
                      <select value="" onChange={e => { const v = e.target.value; if (v === '__new__') newTeam(r.id); else if (v) assignTeam(r.id, v); }}
                        className="border border-[#e0e0e5] rounded-lg px-1.5 py-1 text-[11px] bg-white shrink-0">
                        <option value="">Assign...</option>
                        {teamNames.map(t => <option key={t} value={t}>{t}</option>)}
                        <option value="__new__">+ New team...</option>
                      </select>
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <p className="text-[11px] text-[#86868b] mt-3">Teams save instantly. We draft balanced rosters by age and position - the F/D/G split on each card keeps the balance honest.</p>
          </div>
        );
      })()}

      {/* ============ JERSEYS TAB - the production sheet per player ============ */}
      {tab === 'jerseys' && loaded && (() => {
        const paid = rows.filter((r: any) => isPaid(r));
        if (paid.length === 0) return <div className="bg-white rounded-2xl shadow-sm border border-[#e8e8ed] p-10 text-center text-sm text-[#86868b]">No paid registrations yet.</div>;
        const ORDER = ['Mite', 'Squirt', 'Pee Wee', 'Bantam', 'Midget', 'Unknown'];
        const sorted = [...paid].sort((a: any, b: any) =>
          (ORDER.indexOf(divisionOf(a.birth_year)) - ORDER.indexOf(divisionOf(b.birth_year)))
          || String(a.player_name).localeCompare(String(b.player_name)));
        const jerseyName = (r: any) => r.jersey_name || String(r.player_name || '').trim().split(/\s+/).slice(-1)[0] || '';
        const goalieCut = (r: any) => String(r.jersey_size || '').startsWith('GC-') || String(r.jersey_size || '').startsWith('Goalie Cut ');
        const withSize = sorted.filter((r: any) => r.jersey_size).length;
        const goalies = sorted.filter(goalieCut).length;
        const repick = sorted.filter((r: any) => !r.jersey_size && r.jersey_size_old).length;
        const missing = sorted.length - withSize;
        const dupes: Record<string, number> = {};
        for (const r of sorted) {
          const num = String(r.jersey_number_request || r.jersey_number || '').trim();
          if (num) dupes[`${divisionOf(r.birth_year)}|${num}`] = (dupes[`${divisionOf(r.birth_year)}|${num}`] || 0) + 1;
        }
        const exportJerseys = () => {
          const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
          const lines = [['Division', 'Team', 'Player', 'Name on Jersey', 'Number', 'Cut', 'Jersey Size'].join(',')];
          for (const r of sorted) {
            lines.push([divisionOf(r.birth_year), r.assigned_team || '', r.player_name, jerseyName(r),
              r.jersey_number_request || r.jersey_number || '', goalieCut(r) ? 'Goalie Cut' : (r.jersey_size ? 'Regular' : ''), r.jersey_size || ''].map(esc).join(','));
          }
          const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `lights-out-jersey-production-${new Date().toISOString().slice(0, 10)}.csv`;
          a.click();
          URL.revokeObjectURL(a.href);
        };
        return (
          <div>
            <div className="flex flex-wrap items-center gap-3 mb-4">
              {([['all', 'Players', sorted.length], ['picked', 'Sizes picked', withSize], ['goalie', 'Goalie cut', goalies], ['repick', 'Re-picks pending', repick], ['missing', 'Missing size', missing]] as const).map(([k, l, n]) => (
                <button key={k} onClick={() => setJerseyFilter(jerseyFilter === k ? 'all' : k)}
                  className={`text-left rounded-2xl px-4 py-2 shadow-sm border transition select-none ${jerseyFilter === k
                    ? 'bg-[#f0f7ff] border-[#003e79] ring-1 ring-inset ring-[#003e79]'
                    : 'bg-white border-[#e8e8ed] hover:border-[#003e79]/50'}`}>
                  <p className="text-[10px] font-bold text-[#86868b] uppercase tracking-wide">{l}</p>
                  <p className={`text-xl font-black leading-tight ${l === 'Missing size' && n > 0 ? 'text-amber-600' : l === 'Re-picks pending' && n > 0 ? 'text-orange-600' : 'text-[#003e79]'}`}>{n}</p>
                </button>
              ))}
              <div className="ml-auto flex flex-col items-end gap-1.5">
                <div className="flex items-center gap-2">
                  {missing > 0 && (
                    <button onClick={() => sendMissingNudge(missing)} disabled={nudgeBusy}
                      className="px-4 py-2 rounded-full text-sm font-bold bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-50">
                      {nudgeBusy ? 'Sending...' : `Email ${missing} missing-size famil${missing === 1 ? 'y' : 'ies'}`}
                    </button>
                  )}
                  <button onClick={exportJerseys}
                    className="px-4 py-2 rounded-full text-sm font-bold bg-[#003e79] text-white hover:bg-[#00315f]">
                    Export production sheet
                  </button>
                </div>
                {nudgeMsg && <p className="text-xs font-semibold text-[#0a6ebd]">{nudgeMsg}</p>}
              </div>
            </div>
            {jerseyFilter !== 'all' && (
              <p className="text-[11px] font-bold text-[#003e79] mb-2">
                Showing {({ picked: 'players with a size picked', goalie: 'goalie cut jerseys', repick: 're-picks pending', missing: 'players missing a size' } as any)[jerseyFilter]} - click the tile again to clear.
              </p>
            )}
            <div className="bg-white rounded-2xl shadow-sm border border-[#e8e8ed] overflow-x-auto">
              <table className="w-full text-sm" style={{ fontVariantNumeric: 'tabular-nums' }}>
                <thead>
                  <tr className="border-b border-[#e8e8ed] bg-[#f8f8fa] text-left">
                    <th className="px-4 py-2.5 text-[11px] font-bold text-[#86868b] uppercase">Player</th>
                    <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase">Division</th>
                    <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase hidden sm:table-cell">Team</th>
                    <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase">Name on jersey</th>
                    <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase text-center">#</th>
                    <th className="px-2 py-2.5 text-[11px] font-bold text-[#86868b] uppercase">Jersey size</th>
                    <th className="px-4 py-2.5 text-[11px] font-bold text-[#86868b] uppercase hidden sm:table-cell">Tee</th>
                  </tr>
                </thead>
                <tbody>
                  {sorted.filter((r: any) => {
                    if (jerseyFilter === 'picked') return !!r.jersey_size;
                    if (jerseyFilter === 'goalie') return goalieCut(r);
                    if (jerseyFilter === 'repick') return !r.jersey_size && !!r.jersey_size_old;
                    if (jerseyFilter === 'missing') return !r.jersey_size;
                    return true;
                  }).map((r: any) => {
                    const num = String(r.jersey_number_request || r.jersey_number || '').trim();
                    const dup = num && dupes[`${divisionOf(r.birth_year)}|${num}`] > 1;
                    return (
                      <tr key={r.id} className="border-b border-[#f8f8fa] last:border-0">
                        <td className="px-4 py-1.5 font-semibold text-[#1d1d1f] whitespace-nowrap">{r.player_name}</td>
                        <td className="px-2 py-1.5 text-[#6e6e73]">{divisionOf(r.birth_year)}</td>
                        <td className="px-2 py-1.5 text-[#6e6e73] hidden sm:table-cell">{r.assigned_team || <span className="text-[#c7c7cc]">-</span>}</td>
                        <td className="px-2 py-1.5 font-semibold text-[#003e79] uppercase">{jerseyName(r)}</td>
                        <td className={`px-2 py-1.5 text-center font-bold ${dup ? 'text-orange-600' : 'text-[#1d1d1f]'}`} title={dup ? 'Number requested by more than one player in this division' : undefined}>{num || '-'}</td>
                        <td className="px-2 py-1.5">
                          {r.jersey_size
                            ? <span className="font-semibold text-[#1d1d1f]">{r.jersey_size}{goalieCut(r) && <span className="text-[10px] font-bold text-orange-600 ml-1.5">GOALIE</span>}</span>
                            : r.jersey_size_old
                              ? <span className="text-xs font-semibold text-orange-600">re-pick pending (was {r.jersey_size_old})</span>
                              : <span className="text-xs font-semibold text-amber-600">missing</span>}
                        </td>
                        <td className="px-4 py-1.5 text-[#6e6e73] hidden sm:table-cell">{r.tee_size || <span className="text-[#c7c7cc]">-</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-[11px] text-[#86868b] mt-2">Orange numbers are requested by more than one player in that division - final numbers get settled when teams lock. The export carries division, team, name, number, cut and size, ready for the manufacturer.</p>

            {/* Size totals + the sizes email tools - quantities per size for
                the manufacturer order, moved here from the Swag tab */}
            {(() => {
              const unsent = paid.filter((r: any) => !r.sizes_email_sent_at).length;
              const allEmailed = unsent === 0;
              const JORDER = ['CHILD-36', 'YXS-38', 'YS-40', 'YM-42', 'YL-44', 'YXL-46', 'AS-48', 'AM-50', 'AL-52', 'AXL-54', 'A2XL-56', 'A3XL-58', 'A4XL-60', 'GC-44', 'GC-46', 'GC-48', 'GC-50', 'GC-52', 'GC-54', 'GC-56', 'GC-58', 'GC-60', 'GC-62', 'GC-64'];
              const TORDER = ['Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult S', 'Adult M', 'Adult L', 'Adult XL', 'Adult XXL'];
              const jc: Record<string, number> = {}; const tc: Record<string, number> = {};
              for (const r of paid) {
                const j = String((r as any).jersey_size || '');
                if (j) jc[j] = (jc[j] || 0) + 1;
                const t = (r as any).tee_size; if (t) tc[t] = (tc[t] || 0) + 1;
              }
              const jRows = [...JORDER.filter(sz => jc[sz]), ...Object.keys(jc).filter(sz => !JORDER.includes(sz)).sort()];
              const tRows = [...TORDER.filter(sz => tc[sz]), ...Object.keys(tc).filter(sz => !TORDER.includes(sz)).sort()];
              const sum = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0);
              return (
                <div className={`border rounded-2xl px-4 py-3 shadow-sm mt-5 ${allEmailed ? 'bg-emerald-50 border-emerald-300' : 'bg-white border-[#e8e8ed]'}`}>
                  <p className={`text-[11px] font-bold uppercase tracking-widest mb-1.5 ${allEmailed ? 'text-emerald-700' : 'text-[#86868b]'}`}>
                    Size totals{allEmailed ? ' - all families emailed' : ''}
                  </p>
                  {jRows.length === 0 && tRows.length === 0 ? (
                    <p className="text-sm text-[#86868b]">No sizes picked yet on the new chart.</p>
                  ) : (
                    <div className="flex flex-wrap gap-8">
                      <div>
                        <table className="text-sm" style={{ fontVariantNumeric: 'tabular-nums' }}>
                          <thead>
                            <tr>
                              <th className="text-left pr-6 py-1 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Jersey size</th>
                              <th className="text-right py-1 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Qty</th>
                            </tr>
                          </thead>
                          <tbody>
                            {jRows.map(sz => (
                              <tr key={sz} className="border-t border-[#f0f0f2]">
                                <td className="pr-6 py-1 font-semibold text-[#1d1d1f] whitespace-nowrap">{sz}{sz.startsWith('GC-') ? <span className="text-[10px] font-bold text-orange-600 ml-1.5">GOALIE</span> : ''}</td>
                                <td className="py-1 text-right font-bold text-[#003e79]">{jc[sz]}</td>
                              </tr>
                            ))}
                            <tr className="border-t-2 border-[#e8e8ed]">
                              <td className="pr-6 py-1 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Total</td>
                              <td className="py-1 text-right font-black text-[#003e79]">{sum(jc)}</td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                      <div>
                        <table className="text-sm" style={{ fontVariantNumeric: 'tabular-nums' }}>
                          <thead>
                            <tr>
                              <th className="text-left pr-6 py-1 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Tee size</th>
                              <th className="text-right py-1 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Qty</th>
                            </tr>
                          </thead>
                          <tbody>
                            {tRows.map(sz => (
                              <tr key={sz} className="border-t border-[#f0f0f2]">
                                <td className="pr-6 py-1 font-semibold text-[#1d1d1f] whitespace-nowrap">{sz}</td>
                                <td className="py-1 text-right font-bold text-[#003e79]">{tc[sz]}</td>
                              </tr>
                            ))}
                            <tr className="border-t-2 border-[#e8e8ed]">
                              <td className="pr-6 py-1 text-[10px] font-bold text-[#86868b] uppercase tracking-wide">Total</td>
                              <td className="py-1 text-right font-black text-[#003e79]">{sum(tc)}</td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                  <div className={`mt-3 pt-3 border-t ${allEmailed ? 'border-emerald-200' : 'border-[#f0f0f2]'}`}>
                    <p className="text-[11px] font-bold text-[#86868b] uppercase tracking-widest mb-2">Sizes email</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <input type="email" value={testEmail} onChange={e => setTestEmail(e.target.value)}
                        placeholder="you@email.com"
                        className="border border-[#e0e0e5] rounded-lg px-3 py-1.5 text-sm w-52 focus:ring-2 focus:ring-[#003e79]/20 outline-none" />
                      <button onClick={sendSizesTest} disabled={sizesBusy}
                        className="px-4 py-1.5 rounded-full text-sm font-semibold border border-[#003e79] text-[#003e79] hover:bg-[#f0f7ff] disabled:opacity-50">
                        Send me a test
                      </button>
                      {unsent > 0 && (
                        <button onClick={() => sendSizesBlast(unsent)} disabled={sizesBusy}
                          className="px-4 py-1.5 rounded-full text-sm font-semibold bg-[#003e79] text-white hover:bg-[#00315f] disabled:opacity-50">
                          {`Approve + email ${unsent} famil${unsent === 1 ? 'y' : 'ies'}`}
                        </button>
                      )}
                    </div>
                    {sizesMsg && <p className="text-xs font-semibold text-[#0a6ebd] mt-2">{sizesMsg}</p>}
                    <p className="text-[11px] text-[#86868b] mt-1.5">
                      The test uses a real player so every link works. The real send skips anyone already emailed.
                    </p>
                  </div>
                </div>
              );
            })()}
          </div>
        );
      })()}

      {/* ============ SCHEDULE TAB - unlocks as teams come together ============ */}
      {tab === 'schedule' && loaded && (() => {
        const paid = rows.filter((r: any) => isPaid(r));
        const ORDER = ['Mite', 'Squirt', 'Pee Wee', 'Bantam', 'Midget'];
        const byDiv: Record<string, { players: number; teams: Set<string> }> = {};
        for (const r of paid) {
          const d = divisionOf(r.birth_year);
          const a = (byDiv[d] = byDiv[d] || { players: 0, teams: new Set<string>() });
          a.players++;
          if (r.assigned_team) a.teams.add(r.assigned_team);
        }
        const divs = ORDER.filter(d => byDiv[d]);
        return (
          <div>
            <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-3 mb-5">
              {divs.map(d => {
                const a = byDiv[d];
                const t = a.teams.size;
                const ready = t >= 2;
                return (
                  <div key={d} className={`rounded-2xl px-4 py-3 shadow-sm border ${ready ? 'bg-white border-emerald-300' : 'bg-white border-[#e8e8ed]'}`}>
                    <p className="text-[11px] font-bold text-[#6e6e73] uppercase tracking-wide">{d}</p>
                    <p className="text-2xl font-black text-[#003e79] leading-tight">{t}<span className="text-[11px] font-bold text-[#86868b] ml-1.5">team{t === 1 ? '' : 's'}</span></p>
                    <p className="text-[11px] text-[#86868b] font-semibold">{a.players} players</p>
                    <p className={`text-[10px] font-bold uppercase tracking-wide mt-1 ${ready ? 'text-emerald-700' : 'text-[#a1a1a6]'}`}>{ready ? 'Ready to schedule' : 'Needs teams first'}</p>
                  </div>
                );
              })}
            </div>
            <div className="bg-white rounded-2xl shadow-sm border border-[#e8e8ed] p-8 text-center">
              <p className="text-base font-bold text-[#1d1d1f] mb-2">The schedule builder lands here next.</p>
              <p className="text-sm text-[#6e6e73] max-w-lg mx-auto leading-relaxed">
                Build teams on the Teams tab first - once a division has its rosters, we lay out the June 11-13 weekend here:
                round robin inside each division, then a championship night under the glow. Game times, rinks and matchups
                will all be managed from this tab.
              </p>
              <button onClick={() => setTab('teams')}
                className="mt-4 px-5 py-2 rounded-full text-sm font-bold bg-[#003e79] text-white hover:bg-[#00315f]">
                Go build teams
              </button>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

/* Small SVG status icons - consistent stroke style, meaning on hover */
const icCls = 'w-4 h-4 inline-block';
const Ic = {
  Check: ({ title }: { title: string }) => (
    <span title={title}><svg className={`${icCls} text-emerald-600`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round"><path d="M5 13l4 4L19 7" /></svg></span>
  ),
  Clock: ({ title }: { title: string }) => (
    <span title={title}><svg className={`${icCls} text-amber-500`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg></span>
  ),
  X: ({ title }: { title: string }) => (
    <span title={title}><svg className={`${icCls} text-red-500`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.8} strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></span>
  ),
  Alert: ({ title }: { title: string }) => (
    <span title={title}><svg className={`${icCls} text-red-500`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round"><path d="M12 3L2 20h20L12 3z" /><path d="M12 10v4" /><path d="M12 17.5v.5" /></svg></span>
  ),
  Dollar: ({ title }: { title: string }) => (
    <span title={title}><svg className={`${icCls} text-amber-500`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round"><path d="M12 2v20" /><path d="M17 6.5c-1-1.5-2.7-2-5-2-2.8 0-5 1.2-5 3.5s2.4 3 5 3.5 5 1.2 5 3.5-2.2 3.5-5 3.5c-2.3 0-4-.5-5-2" /></svg></span>
  ),
  Mail: ({ title }: { title: string }) => (
    <span title={title}><svg className={`${icCls} text-[#0077b0]`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 7l9 6 9-6" /></svg></span>
  ),
  Key: ({ title }: { title: string }) => (
    <span title={title}><svg className={`${icCls} text-[#0077b0]`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="15" r="4" /><path d="M11 12L20 3" /><path d="M16 7l3 3" /></svg></span>
  ),
  Circle: ({ title }: { title: string }) => (
    <span title={title}><svg className={`${icCls} text-[#0077b0]`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4}><circle cx="12" cy="12" r="7" /></svg></span>
  ),
  Dash: ({ title }: { title: string }) => (
    <span title={title}><svg className={`${icCls} text-[#c7c7cc]`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.6} strokeLinecap="round"><path d="M6 12h12" /></svg></span>
  ),
  Legend: () => (
    <p className="text-[11px] text-[#86868b] mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="flex items-center gap-1"><Ic.Check title="" /> done</span>
      <span className="flex items-center gap-1"><Ic.Clock title="" /> waiting</span>
      <span className="flex items-center gap-1"><Ic.Dollar title="" /> balance due</span>
      <span className="flex items-center gap-1"><Ic.Alert title="" /> star not found</span>
      <span className="flex items-center gap-1"><Ic.Key title="" /> invite code (hover to see it)</span>
      <span className="flex items-center gap-1"><Ic.Circle title="" /> request, no code yet</span>
      <span className="flex items-center gap-1"><Ic.Mail title="" /> code sent</span>
      <span className="flex items-center gap-1"><Ic.X title="" /> no</span>
      <span>- hover any icon for details, click a row to expand</span>
    </p>
  ),
};
