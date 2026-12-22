'use client';

import React from 'react';

import { useSearchParams } from 'next/navigation';
import { useEffect, useState, useCallback, useRef, Suspense } from 'react';

const API_BASE = 'https://uht.chad-157.workers.dev/api';

// Staff entry (directors/admins arriving from the app or while signed in on
// the website): no PIN in the URL - writes authenticate with the signed-in
// account's token instead. The API's game-write gate accepts either.
const staffToken = () => { try { return localStorage.getItem('uht_token') || ''; } catch { return ''; } };
const authHeaders = (pin?: string | null): Record<string, string> => {
  const p = (pin || '').trim();
  if (p) return { 'Content-Type': 'application/json', 'X-Scorekeeper-Pin': p };
  const t = staffToken();
  return t ? { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` } : { 'Content-Type': 'application/json' };
};

// USA Hockey penalty codes — grouped by severity
const PENALTIES_MINOR = [
  { code: 'TRIP', name: 'Tripping', min: 2 },
  { code: 'ROUGH', name: 'Roughing', min: 2 },
  { code: 'HOOK', name: 'Hooking', min: 2 },
  { code: 'SLASH', name: 'Slashing', min: 2 },
  { code: 'CROSS', name: 'Cross-Check', min: 2 },
  { code: 'HIGHST', name: 'High Stick', min: 2 },
  { code: 'HOLD', name: 'Holding', min: 2 },
  { code: 'INTER', name: 'Interference', min: 2 },
  { code: 'BOARD', name: 'Boarding', min: 2 },
  { code: 'ELBOW', name: 'Elbowing', min: 2 },
  { code: 'DELAY', name: 'Delay of Game', min: 2 },
  { code: 'UNSPORT', name: 'Unsportsmanlike', min: 2 },
  { code: 'TOOMANY', name: 'Too Many Men', min: 2 },
  { code: 'CHARGE', name: 'Charging', min: 2 },
  { code: 'KNEE', name: 'Kneeing', min: 2 },
  { code: 'SPEAR', name: 'Spearing', min: 2 },
  { code: 'HC', name: 'Head Contact', min: 2 },
  { code: 'HOLDST', name: 'Hold Stick', min: 2 },
  { code: 'BENCH', name: 'Bench Minor', min: 2 },
  { code: 'GOALI', name: 'Goalie Int.', min: 2 },
];
const PENALTIES_MAJOR = [
  { code: 'BOARD5', name: 'Boarding', min: 5 },
  { code: 'CHARGE5', name: 'Charging', min: 5 },
  { code: 'CHECK5', name: 'Check Behind', min: 5 },
  { code: 'FIGHT', name: 'Fighting', min: 5 },
  { code: 'HIGHST5', name: 'High Stick', min: 5 },
  { code: 'SPEAR5', name: 'Spearing', min: 5 },
  { code: 'SLASH5', name: 'Slashing', min: 5 },
];
const PENALTIES_MISCONDUCT = [
  { code: 'MISC', name: 'Misconduct', min: 10 },
  { code: 'GMSC', name: 'Game Misconduct', min: 10 },
];

interface GameEvent {
  id: string;
  event_type: string;
  team_id: string;
  jersey_number: string | null;
  assist1_jersey: string | null;
  assist2_jersey: string | null;
  penalty_type: string | null;
  penalty_minutes: number | null;
  penalty_end_time?: string | null;
  period: number;
  details: string | null;
  game_time: string | null;
  goalie_jersey?: string | null;
}

interface ShotRecord { team_id: string; period: number; shot_count: number; }

interface RosterPlayer {
  id: string;
  first_name: string;
  last_name: string;
  jersey_number: string;
  position: string;
}

interface GameData {
  id: string;
  home_team_id: string;
  away_team_id: string;
  home_team_name: string;
  away_team_name: string;
  home_score: number;
  away_score: number;
  status: string;
  period: number;
  game_number: number;
  game_type?: string | null;
  age_group: string;
  division_level: string;
  rink_name: string;
  events: GameEvent[];
  shots: ShotRecord[];
}

type ModalType = null | 'goal' | 'penalty' | 'shots' | 'roster' | 'three-stars' | 'shootout' | 'goalie' | 'switch-goalie' | 'notes' | 'officials' | 'menu';
type GoalStep = 'team' | 'player' | 'assist1' | 'assist2' | 'time' | 'goalie' | 'strength';
type PenaltyStep = 'team' | 'player' | 'type' | 'time' | 'length';

// Every penalty offers the same five lengths; the scorekeeper picks the one
// the refs assessed (Johnny, Nov 2026). The catalog's own minutes is only
// the pre-highlighted default. Youth minors are often 1:30.
const PENALTY_LENGTHS = [1.5, 2, 3, 4, 5, 6, 10];
const PENALTY_LENGTH_TAGS: Record<string, string> = { '1.5': 'Minor', '2': 'Minor', '3': 'Double Minor', '4': 'Double Minor', '5': 'Major', '6': 'Major', '10': 'Misconduct' };
// PP / SH / EN goal label: explicit tag in details, or derived from an
// empty-net goalie pick on older rows
const goalStrengthOf = (ev: any): string => {
  const d = String(ev?.details || '').toUpperCase();
  if (d === 'PP' || d === 'SH' || d === 'EN') return d;
  return String(ev?.goalie_jersey || '').toUpperCase() === 'EN' ? 'EN' : '';
};

const fmtPenLen = (m: any) => {
  const s = Math.round((Number(m) || 0) * 60);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function ScoringPageInner() {
  const searchParams = useSearchParams();
  const gameId = searchParams.get('gameId');
  const pin = searchParams.get('pin');
  // Keypad PIN or a signed-in staff account - either unlocks writes
  const canWrite = () => !!pin || !!staffToken();

  const [game, setGame] = useState<GameData | null>(null);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<ModalType>(null);
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState('');
  const [showLog, setShowLog] = useState(false);
  // Scoresheet period filter (GameSheet-style header tabs)
  const [viewPeriod, setViewPeriod] = useState<number | 'all'>('all');
  // Shots modal period override (null = the game's current/last period)
  const [shotsPeriod, setShotsPeriod] = useState<number | null>(null);
  // Period a new goal/penalty is recorded against - defaults to the game's
  // current period when the modal opens, but scorekeepers can back-date a
  // missed call to an earlier period
  const [entryPeriod, setEntryPeriod] = useState<number>(1);
  // Goal/penalty line being edited
  const [editEvent, setEditEvent] = useState<GameEvent | null>(null);
  // Announcer script popup (the megaphone)
  const [announceEvent, setAnnounceEvent] = useState<GameEvent | null>(null);

  // Roster
  const [homePlayers, setHomePlayers] = useState<RosterPlayer[]>([]);
  const [awayPlayers, setAwayPlayers] = useState<RosterPlayer[]>([]);
  const [rosterLoaded, setRosterLoaded] = useState(false);
  // Full USA Hockey penalty list from the API (single source of truth);
  // the hardcoded lists below remain only as an offline fallback
  const [penaltyGroups, setPenaltyGroups] = useState<{ key: string; label: string; color: string; items: { code: string; name: string; min: number }[] }[] | null>(null);
  useEffect(() => {
    fetch(`${API_BASE}/scoring/penalty-codes`)
      .then(r => r.json())
      .then((j: any) => {
        if (!j.success || !j.data) return;
        const groups: Record<string, { code: string; name: string; min: number }[]> = {};
        Object.entries(j.data as Record<string, any>).forEach(([code, p]: any) => {
          (groups[p.category] = groups[p.category] || []).push({ code, name: p.name, min: p.minutes });
        });
        const META: Record<string, { label: string; color: string }> = {
          minor: { label: 'Minor (2:00)', color: 'bg-amber-500 active:bg-amber-600' },
          double: { label: 'Double Minor (4:00)', color: 'bg-orange-500 active:bg-orange-600' },
          major: { label: 'Major (5:00)', color: 'bg-red-600 active:bg-red-700' },
          misconduct: { label: 'Misconduct (10:00)', color: 'bg-[#003e79] active:bg-[#002d5a]' },
          game_misconduct: { label: 'Game Misconduct', color: 'bg-purple-700 active:bg-purple-800' },
          match: { label: 'Match Penalty (Ejection)', color: 'bg-rose-900 active:bg-rose-950' },
        };
        const order = ['minor', 'double', 'major', 'misconduct', 'game_misconduct', 'match'];
        setPenaltyGroups(order.filter(k => groups[k]?.length).map(k => ({
          key: k, label: META[k].label, color: META[k].color,
          items: groups[k].sort((a, b) => a.name.localeCompare(b.name)),
        })));
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [lineupsLoaded, setLineupsLoaded] = useState(false);

  // GameSheet-style sections
  type Section = 'details' | 'visitor' | 'home' | 'scoring' | 'postgame';
  const [section, setSection] = useState<Section>('scoring');
  // Collapsible sidebar (tablet/desktop) - remembered per device
  const [navCollapsed, setNavCollapsed] = useState(false);
  useEffect(() => { try { if (localStorage.getItem('uht_nav_collapsed') === '1') setNavCollapsed(true); } catch {} }, []);
  const toggleNav = () => setNavCollapsed(v => { try { localStorage.setItem('uht_nav_collapsed', v ? '0' : '1'); } catch {} return !v; });
  // In-page confirm: native window.confirm() is unreliable (and can crash)
  // inside the app's kiosk WebView
  const [confirmBox, setConfirmBox] = useState<{ text: string; okLabel: string; onOk: () => void; onCancel?: () => void } | null>(null);
  const [lineupState, setLineupState] = useState<any>(null);
  const fetchLineupState = useCallback(async () => {
    if (!gameId) return;
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/lineup-state`);
      const json = await res.json();
      if (json.success) setLineupState(json.data);
    } catch { /* */ }
  }, [gameId]);
  useEffect(() => { fetchLineupState(); }, [fetchLineupState, lineupsLoaded]);

  // Pre-game warnings: shown in red on Game Details, dismissable with X
  const [dismissedWarnings, setDismissedWarnings] = useState<string[]>([]);
  useEffect(() => {
    if (!gameId) return;
    try { setDismissedWarnings(JSON.parse(localStorage.getItem(`uht_warn_${gameId}`) || '[]')); } catch {}
  }, [gameId]);
  const dismissWarning = (id: string) => {
    setDismissedWarnings(prev => {
      const next = prev.includes(id) ? prev : [...prev, id];
      try { localStorage.setItem(`uht_warn_${gameId}`, JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const awaySigned = !!lineupState?.away?.signoff;
  const homeSigned = !!lineupState?.home?.signoff;
  const allWarnings: { id: string; text: string; fix: 'visitor' | 'home' }[] = [];
  if (lineupState && !awaySigned) allWarnings.push({ id: 'visitor_signoff', text: `The visitor lineup (${game?.away_team_name || 'Away'}) has not been signed off by the coach.`, fix: 'visitor' });
  if (lineupState && !homeSigned) allWarnings.push({ id: 'home_signoff', text: `The home lineup (${game?.home_team_name || 'Home'}) has not been signed off by the coach.`, fix: 'home' });
  const warnings = game?.status === 'final' ? [] : allWarnings.filter(w => !dismissedWarnings.includes(w.id));

  // Goal state
  const [goalStep, setGoalStep] = useState<GoalStep>('team');
  const [goalTeamId, setGoalTeamId] = useState('');
  const [goalJersey, setGoalJersey] = useState('');
  const [goalAssist1, setGoalAssist1] = useState('');
  const [goalAssist2, setGoalAssist2] = useState('');
  const [goalTime, setGoalTime] = useState('');
  const [goalGoalie, setGoalGoalie] = useState<string | null>(null);

  // Penalty state
  const [penaltyStep, setPenaltyStep] = useState<PenaltyStep>('team');
  const [penaltyTeamId, setPenaltyTeamId] = useState('');
  const [penaltyJersey, setPenaltyJersey] = useState('');
  const [penaltyPick, setPenaltyPick] = useState<{ code: string; name?: string; min: number } | null>(null);
  const [penaltyTime, setPenaltyTime] = useState('');
  const [penaltySearch, setPenaltySearch] = useState('');

  // Three Stars
  const [star1, setStar1] = useState({ teamId: '', jersey: '', name: '' });
  const [star2, setStar2] = useState({ teamId: '', jersey: '', name: '' });
  const [star3, setStar3] = useState({ teamId: '', jersey: '', name: '' });
  // The server auto-assigns stars on final - load them so the modal shows
  // the picks and lets the scorekeeper adjust rather than start blank
  useEffect(() => {
    if (modal !== 'three-stars' || !gameId) return;
    fetch(`${API_BASE}/scoring/games/${gameId}/three-stars`)
      .then(r => r.json())
      .then((j: any) => {
        if (!j.success) return;
        const setters = [setStar1, setStar2, setStar3];
        for (const row of (j.data || [])) {
          const set = setters[(row.star_number || 0) - 1];
          if (set) set({ teamId: row.team_id || '', jersey: row.jersey_number || '', name: row.player_name || '' });
        }
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modal, gameId]);

  // Shootout
  const [soTeamId, setSoTeamId] = useState('');
  const [soJersey, setSoJersey] = useState('');
  const [soGoalieJersey, setSoGoalieJersey] = useState('');
  const [soRound, setSoRound] = useState(1);
  const [soSequence, setSoSequence] = useState(1);

  // Goalie stats
  const [goalieTeamId, setGoalieTeamId] = useState('');
  const [goalieJersey, setGoalieJersey] = useState('');
  const [goalieName, setGoalieName] = useState('');
  const [goalieToi, setGoalieToi] = useState(0);
  const [goalieSa, setGoalieSa] = useState(0);
  const [goalieGa, setGoalieGa] = useState(0);

  // Note
  const [noteContent, setNoteContent] = useState('');

  // Flash feedback
  const [flash, setFlash] = useState('');

  // Unsent shots-clicker taps (key `teamId|period` -> latest local count);
  // declared before fetchGame so the poll can overlay them
  const shotsPendingRef = useRef<Record<string, number>>({});
  const shotsTimersRef = useRef<Record<string, any>>({});

  const fetchGame = useCallback(async () => {
    if (!gameId) return;
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}`);
      const json = await res.json();
      if (json.success && json.data) {
        let g = json.data;
        // Re-apply the unsent outbox on top so the score never jumps back
        try {
          const q = JSON.parse(localStorage.getItem(`uht_outbox_${gameId}`) || '[]');
          for (const ev of q) {
            if (ev.eventType === 'goal' && ev.teamId && ev.teamId === g.home_team_id) g = { ...g, home_score: (g.home_score || 0) + 1 };
            else if (ev.eventType === 'goal' && ev.teamId && ev.teamId === g.away_team_id) g = { ...g, away_score: (g.away_score || 0) + 1 };
            else if (ev.eventType === 'game_start') g = { ...g, status: 'in_progress', period: Math.max(1, g.period || 0) };
            else if (ev.eventType === 'period_start' && ev.period) g = { ...g, status: 'in_progress', period: ev.period };
            else if (ev.eventType === 'period_end') g = { ...g, status: 'intermission' };
            else if (ev.eventType === 'game_end') g = { ...g, status: 'final' };
          }
        } catch {}
        // Shots taps that haven't synced yet must not jump backwards when
        // the 10s poll lands - overlay the pending local counts
        try {
          const pending = shotsPendingRef.current || {};
          for (const key of Object.keys(pending)) {
            const [tid, perStr] = key.split('|');
            const per = Number(perStr);
            const shots = Array.isArray(g.shots) ? [...g.shots] : [];
            const i = shots.findIndex((s: any) => s.team_id === tid && s.period === per);
            if (i >= 0) shots[i] = { ...shots[i], shot_count: pending[key] };
            else shots.push({ team_id: tid, period: per, shot_count: pending[key] });
            g = { ...g, shots };
          }
        } catch {}
        setGame(g);
      }
    } catch (err) { console.error('Failed to fetch game:', err); }
    finally { setLoading(false); }
  }, [gameId]);

  // Fetch roster
  const fetchRoster = useCallback(async () => {
    if (!gameId || rosterLoaded) return;
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/roster`);
      const json = await res.json();
      if (json.success) {
        setHomePlayers(json.data.homePlayers || []);
        setAwayPlayers(json.data.awayPlayers || []);
        setLineupsLoaded(json.data.lineupsLoaded || false);
        setRosterLoaded(true);
      }
    } catch { /* */ }
  }, [gameId, rosterLoaded]);

  useEffect(() => { fetchGame(); }, [fetchGame]);
  useEffect(() => { if (game) fetchRoster(); }, [game, fetchRoster]);
  // Bad rink wifi can kill the one-shot roster fetch - keep retrying until
  // it lands so the scorekeeper never sits on an empty roster
  useEffect(() => {
    if (!game || rosterLoaded) return;
    const iv = setInterval(fetchRoster, 8000);
    return () => clearInterval(iv);
  }, [game, rosterLoaded, fetchRoster]);

  // Live refresh: score AND lineup state (sign-offs, statuses, starting
  // goalie) every 10s, so a coach signing on one device shows up on every
  // other open console without a manual refresh
  useEffect(() => {
    const interval = setInterval(() => { fetchGame(); fetchLineupState(); }, 10000);
    return () => clearInterval(interval);
  }, [fetchGame, fetchLineupState]);

  // Shots lookup
  const shotsMap: Record<string, Record<number, number>> = {};
  if (game?.shots) {
    for (const s of game.shots) {
      if (!shotsMap[s.team_id]) shotsMap[s.team_id] = {};
      shotsMap[s.team_id][s.period] = s.shot_count;
    }
  }

  const headers = () => authHeaders(pin);

  // ===== OFFLINE OUTBOX =====
  // Rink wifi dies mid-game. Every event carries a clientEventId (server
  // dedupes replays). A failed send is queued in localStorage, the score
  // keeps moving locally, and the queue drains whenever signal returns.
  const outboxKey = `uht_outbox_${gameId}`;
  const readOutbox = (): any[] => { try { return JSON.parse(localStorage.getItem(outboxKey) || '[]'); } catch { return []; } };
  const writeOutbox = (q: any[]) => { try { localStorage.setItem(outboxKey, JSON.stringify(q)); } catch {} setQueued(q.length); };
  const [queued, setQueued] = useState(0);
  const [syncing, setSyncing] = useState(false);
  useEffect(() => { setQueued(readOutbox().length); }, [gameId]);

  const sendEvent = async (payload: any, timeoutMs = 8000) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/events`, {
        method: 'POST', headers: headers(), body: JSON.stringify(payload), signal: ctrl.signal,
      });
      return await res.json();
    } finally { clearTimeout(t); }
  };

  const applyLocally = (payload: any) => {
    // Optimistic UI so the scorekeeper SEES the goal land while offline
    setGame((g: any) => {
      if (!g) return g;
      const next = { ...g };
      if (payload.eventType === 'goal' && payload.teamId) {
        if (payload.teamId === g.home_team_id) next.home_score = (g.home_score || 0) + 1;
        if (payload.teamId === g.away_team_id) next.away_score = (g.away_score || 0) + 1;
      }
      if (payload.eventType === 'goalie_pull' || payload.eventType === 'goalie_return') {
        // Instant feedback in the goalie switcher - the server copy replaces
        // this on the next fetch
        next.events = [...(g.events || []), {
          id: payload.clientEventId, event_type: payload.eventType, team_id: payload.teamId,
          jersey_number: payload.jerseyNumber || null, period: payload.period || g.period || 1,
          details: payload.details || null,
          created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
        }];
      }
      if (payload.eventType === 'game_start') { next.status = 'in_progress'; next.period = 1; }
      if (payload.eventType === 'period_start' && payload.period) { next.status = 'in_progress'; next.period = payload.period; }
      if (payload.eventType === 'period_end') next.status = 'intermission';
      if (payload.eventType === 'game_end') next.status = 'final';
      return next;
    });
  };

  const drainOutbox = async () => {
    if (syncing) return;
    let q = readOutbox();
    if (q.length === 0) return;
    setSyncing(true);
    let progressed = false;
    while (q.length > 0) {
      try {
        const json = await sendEvent(q[0], 10000);
        if (json?.success) { q = q.slice(1); writeOutbox(q); progressed = true; }
        else { break; } // server rejected (not a network issue) - stop, surface below
      } catch { break; } // still offline - try again next tick
    }
    setSyncing(false);
    if (progressed && q.length === 0) { doFlash('green'); setPostError(''); await fetchGame(); }
  };
  useEffect(() => {
    const iv = setInterval(drainOutbox, 12000);
    const onUp = () => drainOutbox();
    window.addEventListener('online', onUp);
    return () => { clearInterval(iv); window.removeEventListener('online', onUp); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, pin]);

  const postEvent = async (payload: any) => {
    if (!gameId || !canWrite() || posting) return;
    const stamped = { ...payload, clientEventId: (crypto as any).randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}` };
    setPosting(true);

    // game_end is the one event the server may legitimately reject (tied
    // bracket games), so it keeps the confirm-first flow below. Everything
    // else is optimistic: holding every button through a POST plus a full
    // refetch made taps feel frozen on rink wifi (scorekeeper lag
    // complaints, Gateway 11/7). Show it, free the buttons after a short
    // double-tap guard, reconcile with the server reply in the background.
    if (payload.eventType !== 'game_end') {
      applyLocally(stamped);
      doFlash('green');
      setTimeout(() => setPosting(false), 350);
      if (readOutbox().length > 0) {
        // Keep strict order: once anything is queued, new events queue too
        writeOutbox([...readOutbox(), stamped]);
        drainOutbox();
        return;
      }
      try {
        const json = await sendEvent(stamped);
        if (json.success) { setPostError(''); fetchGame(); }
        else {
          doFlash('red');
          setPostError(typeof json.error === 'string' ? json.error : 'That entry was not saved - please try again.');
          fetchGame(); // pull server truth to undo the optimistic change
        }
      } catch {
        // Network problem: queue it (already shown locally), keep scoring
        writeOutbox([...readOutbox(), stamped]);
        setPostError('');
      }
      return;
    }

    try {
      if (readOutbox().length > 0) {
        // Keep strict order: once anything is queued, new events queue too
        writeOutbox([...readOutbox(), stamped]);
        applyLocally(stamped);
        doFlash('green');
        drainOutbox();
        return;
      }
      const json = await sendEvent(stamped);
      if (json.success) { doFlash('green'); setPostError(''); await fetchGame(); }
      else {
        doFlash('red');
        setPostError(typeof json.error === 'string' ? json.error : 'That entry was not saved - please try again.');
      }
    } catch {
      // Network problem: queue it, show it locally, keep scoring
      writeOutbox([...readOutbox(), stamped]);
      applyLocally(stamped);
      doFlash('green');
      setPostError('');
    }
    finally { setPosting(false); }
  };

  // Shots clicker: the counter moves INSTANTLY on every tap and rapid taps
  // collapse into one debounced request carrying the final number (the
  // endpoint stores shotCount verbatim, so last write wins). The old
  // POST-then-refetch-per-tap froze the counter ~1s per tap on rink wifi
  // and dropped taps that read a stale count (scorekeeper lag, Gateway 11/7).
  const shotsPending = shotsPendingRef;
  const shotsTimers = shotsTimersRef;

  const setShotsLocal = (teamId: string, period2: number, count: number) => {
    setGame((g: any) => {
      if (!g) return g;
      const shots = Array.isArray(g.shots) ? [...g.shots] : [];
      const i = shots.findIndex((s: any) => s.team_id === teamId && s.period === period2);
      if (i >= 0) shots[i] = { ...shots[i], shot_count: count };
      else shots.push({ team_id: teamId, period: period2, shot_count: count });
      return { ...g, shots };
    });
  };

  const postShots = (teamId: string, period2: number, shotCount: number) => {
    if (!gameId || !canWrite()) return;
    const key = `${teamId}|${period2}`;
    setShotsLocal(teamId, period2, shotCount);
    shotsPending.current[key] = shotCount;
    clearTimeout(shotsTimers.current[key]);
    shotsTimers.current[key] = setTimeout(async () => {
      const count = shotsPending.current[key];
      let ok = false;
      let rejected = false;
      try {
        const res = await fetch(`${API_BASE}/scoring/games/${gameId}/shots`, {
          method: 'POST', headers: headers(), body: JSON.stringify({ teamId, period: period2, shotCount: count }),
        });
        ok = res.ok;
        // 4xx = the server will never accept this write (bad team/auth) -
        // retrying forever just hammers the API
        rejected = !res.ok && res.status >= 400 && res.status < 500;
      } catch { /* retry below */ }
      if ((ok || rejected) && shotsPending.current[key] === count) {
        delete shotsPending.current[key];
      } else if (!ok && shotsPending.current[key] === count) {
        // Network failure and no newer tap since - retry with the same value
        shotsTimers.current[key] = setTimeout(() => postShots(teamId, period2, count), 4000);
      }
    }, 500);
  };

  const deleteEvent = async (eventId: string) => {
    if (!gameId || !canWrite()) return;
    try {
      await fetch(`${API_BASE}/scoring/games/${gameId}/events/${eventId}`, {
        method: 'DELETE', headers: authHeaders(pin),
      });
      await fetchGame();
    } catch { /* */ }
  };

  const loadLineups = async () => {
    if (!gameId || !canWrite()) return;
    setPosting(true);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/lineups/load`, {
        method: 'POST', headers: headers(),
      });
      const json = await res.json();
      if (json.success) { setLineupsLoaded(true); doFlash('green'); }
    } catch { doFlash('red'); }
    finally { setPosting(false); }
  };

  // Lineups load themselves the moment rosters are known - scorekeepers should
  // never have to know what a lineup is (server side is INSERT OR IGNORE)
  useEffect(() => {
    if (!gameId || !canWrite() || !rosterLoaded || lineupsLoaded) return;
    if (homePlayers.length === 0 && awayPlayers.length === 0) return;
    fetch(`${API_BASE}/scoring/games/${gameId}/lineups/load`, { method: 'POST', headers: headers() })
      .then(r => r.json())
      .then((j: any) => { if (j.success) setLineupsLoaded(true); })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, pin, rosterLoaded, lineupsLoaded]);

  const doFlash = (color: string) => { setFlash(color); setTimeout(() => setFlash(''), 400); };

  // Goal flow with roster - scorekeepers punch in the clock time FIRST,
  // while it's still on the board, then work out who touched the puck
  const resetGoal = () => { setGoalStep('time'); setGoalTeamId(''); setGoalJersey(''); setGoalAssist1(''); setGoalAssist2(''); setGoalTime(''); setGoalGoalie(null); };
  // Placeholder sides (no team linked) have no team to credit - recording
  // against them stores null team ids that tally into both columns
  const unlinkedGame = () => {
    if (game && (!game.home_team_id || !game.away_team_id)) {
      setConfirmBox({
        text: 'This game does not have its real teams linked yet - the names shown are schedule placeholders. Goals, penalties, and shots cannot be recorded until a director links the teams on the admin Schedule page.',
        okLabel: 'OK', onOk: () => {},
      });
      return true;
    }
    return false;
  };

  const openGoal = () => { if (unlinkedGame()) return; resetGoal(); setEntryPeriod(Math.max(1, game?.period || 1)); setModal('goal'); };

  const submitGoal = async (time?: string, goalie?: string | null, strength?: string | null) => {
    await postEvent({
      eventType: 'goal', teamId: goalTeamId,
      jerseyNumber: goalJersey || null, assist1Jersey: goalAssist1 || null, assist2Jersey: goalAssist2 || null,
      period: entryPeriod || game?.period || 1,
      gameTime: time || null,
      goalieJersey: goalie ?? null,
      // PP / SH / EN ride in details; even strength stays null
      details: strength && strength !== 'EV' ? strength : null,
    });
    setModal(null);
  };

  const saveEventEdit = async (fields: any) => {
    if (!gameId || !canWrite() || !editEvent) return;
    setPosting(true);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/events/${editEvent.id}`, {
        method: 'PUT', headers: headers(), body: JSON.stringify(fields),
      });
      const j = await res.json();
      if (j.success) { setEditEvent(null); doFlash('green'); await fetchGame(); } else doFlash('red');
    } catch { doFlash('red'); }
    setPosting(false);
  };

  // Penalty flow with roster - clock time first, then team/player/infraction;
  // picking the infraction submits with the time captured up front
  const resetPenalty = () => { setPenaltyStep('time'); setPenaltyTeamId(''); setPenaltyJersey('');  setPenaltyPick(null); setPenaltyTime(''); setPenaltySearch(''); };
  const openPenalty = () => { if (unlinkedGame()) return; resetPenalty(); setEntryPeriod(Math.max(1, game?.period || 1)); setModal('penalty'); };

  const submitPenalty = (penalty: { code: string; name?: string; min: number }) => {
    setPenaltyPick(penalty);
    setPenaltyStep('length');
  };
  const submitPenaltyWithLength = async (minutes: number, tag?: 'match' | 'gm') => {
    if (!penaltyPick) return;
    await postEvent({
      eventType: 'penalty', teamId: penaltyTeamId,
      jerseyNumber: penaltyJersey || null, penaltyCode: penaltyPick.code, penaltyMinutes: minutes,
      period: entryPeriod || game?.period || 1,
      gameTime: penaltyTime || null,
      // Match = 5 min + ejection; Game Misconduct = ejection at 0:00.
      // The marker makes sheets print the right label
      details: tag === 'match' ? 'match' : tag === 'gm' ? 'game_misconduct' : null,
    });
    setPenaltyPick(null);
    setModal(null);
  };

  // Three Stars
  const submitThreeStars = async () => {
    if (!gameId) return;
    const stars = [star1, star2, star3]
      .map((s, i) => ({ starNumber: i + 1, teamId: s.teamId, jerseyNumber: s.jersey, playerName: s.name }))
      .filter(s => s.teamId && s.jerseyNumber);
    if (stars.length === 0) return;
    setPosting(true);
    try {
      await fetch(`${API_BASE}/scoring/games/${gameId}/three-stars`, {
        method: 'POST', headers: headers(), body: JSON.stringify({ stars }),
      });
      doFlash('green');
    } catch { doFlash('red'); }
    finally { setPosting(false); setModal(null); }
  };

  // Shootout - local tally so the crew can see who leads and end the game
  const [soGoals, setSoGoals] = useState<Record<string, number>>({});
  const submitShootout = async (result: 'goal' | 'save' | 'miss') => {
    if (!gameId || !soTeamId || !soJersey) return;
    setPosting(true);
    try {
      await fetch(`${API_BASE}/scoring/games/${gameId}/shootout`, {
        method: 'POST', headers: headers(),
        body: JSON.stringify({
          teamId: soTeamId, jerseyNumber: soJersey, goalieJersey: soGoalieJersey || null,
          roundNumber: soRound, result, sequenceOrder: soSequence,
        }),
      });
      if (result === 'goal') setSoGoals(prev => ({ ...prev, [soTeamId]: (prev[soTeamId] || 0) + 1 }));
      setSoSequence(prev => prev + 1);
      setSoJersey('');
      setSoGoalieJersey('');
      // Alternate team
      if (game) {
        setSoTeamId(soTeamId === game.home_team_id ? game.away_team_id : game.home_team_id);
      }
      doFlash('green');
    } catch { doFlash('red'); }
    finally { setPosting(false); }
  };

  // Goalie stats
  const submitGoalieStats = async () => {
    if (!gameId || !goalieTeamId || !goalieJersey) return;
    setPosting(true);
    try {
      await fetch(`${API_BASE}/scoring/games/${gameId}/goalie-stats`, {
        method: 'POST', headers: headers(),
        body: JSON.stringify({
          teamId: goalieTeamId, jerseyNumber: goalieJersey, playerName: goalieName || null,
          toiMinutes: goalieToi, shotsAgainst: goalieSa, goalsAgainst: goalieGa,
        }),
      });
      doFlash('green');
    } catch { doFlash('red'); }
    finally { setPosting(false); setModal(null); }
  };

  // Game notes
  const submitNote = async () => {
    if (!gameId || !noteContent.trim()) return;
    setPosting(true);
    try {
      await fetch(`${API_BASE}/scoring/games/${gameId}/notes`, {
        method: 'POST', headers: headers(),
        body: JSON.stringify({ content: noteContent, period: game?.period }),
      });
      setNoteContent('');
      doFlash('green');
    } catch { doFlash('red'); }
    finally { setPosting(false); setModal(null); }
  };

  // Game control events
  const startGame = () => {
    const missing = warnings.map(w => (w.fix === 'visitor' ? 'Away' : 'Home'));
    if (missing.length > 0) {
      setConfirmBox({
        text: `${missing.join(' and ')} lineup${missing.length > 1 ? 's have' : ' has'} NOT been signed off by the coach. Sign-off is required before every game.`,
        okLabel: 'Start Anyway',
        onOk: () => postEvent({ eventType: 'game_start' }),
        onCancel: () => setSection(missing[0] === 'Away' ? 'visitor' : 'home'),
      });
      return;
    }
    postEvent({ eventType: 'game_start' });
  };
  const endPeriod = () => postEvent({ eventType: 'period_end', period: game?.period });
  const startPeriod = () => {
    const next = (game?.period || 0) + 1;
    // Overtime marks the game permanently - make sure it's intentional
    if (next >= 4) {
      setConfirmBox({
        text: `Start OVERTIME? Only do this if the game is tied after 3 periods - the schedule will show this game as an OT game. Current score: ${game?.home_score ?? 0} - ${game?.away_score ?? 0}.`,
        okLabel: 'Start Overtime',
        onOk: () => postEvent({ eventType: 'period_start', period: next }),
      });
      return;
    }
    postEvent({ eventType: 'period_start', period: next });
  };
  const endGame = () => {
    // Tied bracket games need a winner (pool and placement may tie). The
    // server enforces this (it checks recorded shootout rounds), but warn
    // here so the crew records the shootout BEFORE tapping End Game.
    const tied = game && (game.home_score || 0) === (game.away_score || 0);
    const needsWinner = ['quarterfinal', 'semifinal', 'championship'].includes(game?.game_type || '');
    setConfirmBox({
      text: tied && needsWinner
        ? 'The score is tied and this game needs a winner. Record the shootout first (Menu > Shootout) if you have not - the winning goal is added automatically when the game ends.'
        : 'End game and send results to coaches?',
      okLabel: 'End Game',
      onOk: () => postEvent({ eventType: 'game_end' }),
    });
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-[#fafafa] flex items-center justify-center">
        <div className="animate-pulse text-[#86868b] text-xl">Loading game...</div>
      </div>
    );
  }

  if (!game) {
    return (
      <div className="min-h-screen bg-[#fafafa] flex items-center justify-center p-6">
        <div className="text-center">
          <div className="text-4xl mb-4">🏒</div>
          <h1 className="text-xl font-bold text-[#1d1d1f] mb-2">Game Not Found</h1>
          <p className="text-[#6e6e73]">Check your link or go back to the PIN screen.</p>
          <a href="/scoring" className="mt-4 inline-block text-[#003e79] font-semibold underline">Back to PIN Entry</a>
        </div>
      </div>
    );
  }

  const { status, period } = game;
  const isLive = status === 'in_progress';
  const isIntermission = status === 'intermission';
  const isFinal = status === 'final';
  const isScheduled = status === 'scheduled' || status === 'warmup';

  const periodLabel = period === 1 ? '1st' : period === 2 ? '2nd' : period === 3 ? '3rd' : period > 3 ? 'OT' : '';
  const statusLabel = isLive ? `${periodLabel} Period` : isIntermission ? `${periodLabel} Int` : isFinal ? 'Final' : 'Pre-Game';

  // Periods available for recording/correcting (always through 3, plus OT once reached)
  const maxEntryP = Math.max(3, period || 0,
    ...((game.events || []) as any[]).map((e: any) => e.period || 0),
    ...((game.shots || []) as any[]).map((s: any) => s.period || 0));
  const entryPds: number[] = []; for (let i = 1; i <= maxEntryP; i++) entryPds.push(i);
  const pShort = (p2: number) => p2 > 3 ? (p2 === 4 ? 'OT' : `OT${p2 - 3}`) : `P${p2}`;
  // Which period the always-on shots clicker (bottom bar) counts toward
  const shotsBarPeriod = Math.min(Math.max(period || 1, 1), maxEntryP);

  // Who is in net for a team right now: the latest goalie_pull/goalie_return
  // event wins ('EN' = net empty), else the lineup's starting goalie
  const currentGoalieFor = (teamId: string | null): string | null => {
    if (!teamId) return null;
    let latest: any = null;
    for (const e of ((game.events || []) as any[])) {
      if (e.team_id !== teamId) continue;
      if (e.event_type !== 'goalie_pull' && e.event_type !== 'goalie_return') continue;
      if (!latest || String(e.created_at || '') >= String(latest.created_at || '')) latest = e;
    }
    if (latest) return latest.event_type === 'goalie_pull' ? 'EN' : (latest.jersey_number ? String(latest.jersey_number) : null);
    const side = teamId === game.home_team_id ? lineupState?.home : lineupState?.away;
    const starter = (side?.players || []).find((p: any) => p.is_starting_goalie);
    return starter ? String(starter.jersey_number) : null;
  };

  // Period selector shown at the top of the goal/penalty modals so a missed
  // call can be recorded against an earlier period after it has ended
  const renderEntryPeriodPills = () => (
    <div className="flex items-center justify-center gap-2 mb-4">
      <span className="text-[10px] font-bold text-[#86868b] uppercase tracking-widest">Period</span>
      <div className="inline-flex bg-[#f5f5f7] rounded-full p-1">
        {entryPds.map(p2 => (
          <button key={p2} onClick={() => setEntryPeriod(p2)}
            className={`px-4 py-1.5 rounded-full text-xs font-bold transition-colors ${entryPeriod === p2 ? 'bg-[#003e79] text-white' : 'text-[#6e6e73]'}`}>
            {pShort(p2)}
          </button>
        ))}
      </div>
    </div>
  );

  const flashBg = flash === 'green' ? 'bg-emerald-500/20' : flash === 'red' ? 'bg-red-500/20' : '';

  // Roster for team picker
  const playersForTeam = (teamId: string) => teamId === game.home_team_id ? homePlayers : awayPlayers;

  const navWarnings = warnings.length;
  const NAV: { key: 'details' | 'visitor' | 'home' | 'scoring' | 'postgame'; label: string; short: string; badge?: string; ok?: boolean }[] = [
    { key: 'details', label: 'Game Details', short: 'Details', badge: navWarnings > 0 ? `${navWarnings} WARNING${navWarnings > 1 ? 'S' : ''}` : undefined },
    { key: 'visitor', label: 'Away Lineup', short: 'Away', ok: awaySigned },
    { key: 'home', label: 'Home Lineup', short: 'Home', ok: homeSigned },
    { key: 'scoring', label: 'Scoring', short: 'Scoring' },
    { key: 'postgame', label: 'Officials / Post Game', short: 'Officials', ok: !!lineupState?.officialsSignoff },
  ];

  return (
    <div className={`min-h-screen bg-[#fafafa] flex flex-col transition-colors duration-300 ${flashBg}`}>
      {confirmBox && (
        <div className="fixed inset-0 z-[90] bg-black/50 flex items-center justify-center p-6">
          <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full p-5">
            <p className="text-sm text-[#1d1d1f] leading-relaxed">{confirmBox.text}</p>
            <div className="mt-4 flex gap-2 justify-end">
              <button
                className="px-4 py-2.5 rounded-xl border border-gray-300 text-sm font-semibold text-[#3d3d3d]"
                onClick={() => { const cb = confirmBox; setConfirmBox(null); cb.onCancel?.(); }}>
                Cancel
              </button>
              <button
                className="px-4 py-2.5 rounded-xl bg-[#003e79] text-white text-sm font-bold"
                onClick={() => { const cb = confirmBox; setConfirmBox(null); cb.onOk(); }}>
                {confirmBox.okLabel}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* SCOREBOARD */}
      <div className="sticky top-0 z-40 bg-gradient-to-r from-[#003e79] via-[#005599] to-[#00ccff] text-white">
        <div className="flex items-center justify-between px-4 pt-3 pb-1">
          <a href="/scoring" className="text-white/60 text-xs font-semibold">← Back</a>
          <span className="text-white/60 text-xs font-semibold">
            Game #{game.game_number} • {game.age_group}
          </span>
          <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
            isLive ? 'bg-red-500 text-white' : isFinal ? 'bg-white/20 text-white' : 'bg-white/20 text-white'
          }`}>
            {statusLabel}
          </span>
        </div>
        <div className="flex items-center justify-center gap-2 px-4 pb-4 pt-2">
          <div className="text-center flex-1 min-w-0">
            <p className="text-sm font-bold truncate leading-tight">{game.home_team_name}</p>
            <p className="text-[10px] text-white/50">Home</p>
          </div>
          <div className="flex items-baseline gap-3">
            <span className="text-5xl font-black tabular-nums">{game.home_score}</span>
            <span className="text-2xl font-bold text-white/40">—</span>
            <span className="text-5xl font-black tabular-nums">{game.away_score}</span>
          </div>
          <div className="text-center flex-1 min-w-0">
            <p className="text-sm font-bold truncate leading-tight">{game.away_team_name}</p>
            <p className="text-[10px] text-white/50">Away</p>
          </div>
        </div>
      </div>

      {/* GameSheet-style layout: dark sidebar on md+, segmented bar on phones */}
      <div className="flex-1 md:flex md:items-stretch">
        <aside className={`hidden md:block shrink-0 bg-[#003e79] transition-all duration-200 ${navCollapsed ? 'w-14' : 'w-64'}`}>
          <button onClick={toggleNav} title={navCollapsed ? 'Expand menu' : 'Collapse menu'}
            className="w-full flex items-center justify-center gap-2 py-3 border-b border-white/10 text-white/60 hover:bg-white/10 hover:text-white transition-colors">
            <span className="text-base font-black leading-none">{navCollapsed ? '»' : '«'}</span>
            {!navCollapsed && <span className="text-xs font-semibold">Collapse menu</span>}
          </button>
          {NAV.map(item => navCollapsed ? (
            <button key={item.key} onClick={() => setSection(item.key)} title={item.label}
              className={`w-full flex flex-col items-center gap-2 py-4 border-b border-white/10 transition-colors ${
                section === item.key ? 'bg-white/15 text-white' : 'text-white/70 hover:bg-white/10 hover:text-white'
              }`}>
              <span className="text-[11px] font-bold tracking-wide [writing-mode:vertical-rl]">{item.short}</span>
              {item.badge && <span className="w-2.5 h-2.5 rounded-full bg-amber-400" />}
              {item.ok && <span className="w-2.5 h-2.5 rounded-full bg-[#00ccff]" />}
            </button>
          ) : (
            <button key={item.key} onClick={() => setSection(item.key)}
              className={`w-full flex items-center gap-3 px-5 py-4 text-left border-b border-white/10 transition-colors ${
                section === item.key ? 'bg-white/15 text-white' : 'text-white/70 hover:bg-white/10 hover:text-white'
              }`}>
              <span className="flex-1 text-sm font-semibold">{item.label}</span>
              {item.badge && <span className="text-[10px] font-bold bg-amber-400/25 text-amber-200 px-2 py-0.5 rounded">{item.badge}</span>}
              {item.ok && <span className="w-5 h-5 rounded-full bg-[#00ccff] text-[#003e79] text-xs font-black flex items-center justify-center">✓</span>}
            </button>
          ))}
        </aside>

        <div className="flex-1 min-w-0 flex flex-col">
          {/* Mobile section bar */}
          <div className="md:hidden bg-[#003e79] flex">
            {NAV.map(item => (
              <button key={item.key} onClick={() => setSection(item.key)}
                className={`flex-1 py-3.5 text-center relative ${section === item.key ? 'bg-white/15' : ''}`}>
                <span className={`block text-[11px] font-bold ${section === item.key ? 'text-white' : 'text-white/60'}`}>{item.short}</span>
                {item.badge && <span className="absolute top-1.5 right-2 w-2 h-2 rounded-full bg-amber-400" />}
                {item.ok && <span className="absolute top-1.5 right-2 w-2 h-2 rounded-full bg-[#00ccff]" />}
              </button>
            ))}
          </div>

          {section === 'details' && (
            <DetailsSection game={game} gameId={gameId!} pin={pin || ''} onFlash={doFlash}
              warnings={warnings} onFix={(sec) => setSection(sec)} onDismiss={dismissWarning} />
          )}
          {section === 'visitor' && (
            <SectionBoundary label="away lineup">
              <LineupSection label="AWAY" teamName={game.away_team_name} side={lineupState?.away}
                gameId={gameId!} pin={pin || ''} onChanged={fetchLineupState} onFlash={doFlash} />
            </SectionBoundary>
          )}
          {section === 'home' && (
            <SectionBoundary label="home lineup">
              <LineupSection label="HOME" teamName={game.home_team_name} side={lineupState?.home}
                gameId={gameId!} pin={pin || ''} onChanged={fetchLineupState} onFlash={doFlash} />
            </SectionBoundary>
          )}
          {section === 'postgame' && (
            <PostGameSection gameId={gameId!} pin={pin || ''} lineupState={lineupState}
              onChanged={fetchLineupState} setModal={setModal} isFinal={isFinal} onFlash={doFlash} />
          )}

          {section === 'scoring' && (<>
      {/* CONTROLS */}
      <div className="px-4 py-4 space-y-3">
        {isScheduled && (
          <button onClick={startGame} disabled={posting}
            className="w-full py-5 rounded-full bg-emerald-600 text-white text-2xl font-black active:bg-emerald-700 disabled:opacity-50 transition-colors">
            START GAME
          </button>
        )}

        {isLive && (
          <>
            <div className="grid grid-cols-3 gap-3">
              <button onClick={openGoal} disabled={posting}
                className="py-5 rounded-2xl bg-emerald-600 text-white text-base font-black active:bg-emerald-700 disabled:opacity-50">
                GOAL
              </button>
              <button onClick={openPenalty} disabled={posting}
                className="py-5 rounded-2xl bg-amber-500 text-white text-base font-black active:bg-amber-600 disabled:opacity-50">
                PENALTY
              </button>
              <button onClick={() => { if (unlinkedGame()) return; setModal('switch-goalie'); }} disabled={posting}
                className="py-5 rounded-2xl bg-[#003e79] text-white text-base font-black active:bg-[#002d5a] disabled:opacity-50">
                GOALIES
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <button onClick={endPeriod} disabled={posting}
                className="py-4 rounded-full bg-orange-500 text-white text-base font-black active:bg-orange-600 disabled:opacity-50">
                END {periodLabel.toUpperCase()} PERIOD
              </button>
              <button onClick={() => setModal('menu')}
                className="py-4 rounded-full bg-[#003e79] text-white text-base font-black active:bg-[#002d5a]">
                MORE ▾
              </button>
            </div>
            {period >= 3 && (
              <button onClick={endGame} disabled={posting}
                className="w-full py-4 rounded-full bg-red-600 text-white text-lg font-black active:bg-red-700 disabled:opacity-50">
                END GAME
              </button>
            )}
          </>
        )}

        {isIntermission && (
          <div className="space-y-3">
            {/* The period just ended, but the sheet is never locked: record a
                missed goal/penalty/shot before starting the next period */}
            <div className="grid grid-cols-3 gap-3">
              <button onClick={openGoal} disabled={posting}
                className="py-4 rounded-2xl bg-emerald-600 text-white text-sm font-black active:bg-emerald-700 disabled:opacity-50">
                ADD GOAL
              </button>
              <button onClick={openPenalty} disabled={posting}
                className="py-4 rounded-2xl bg-amber-500 text-white text-sm font-black active:bg-amber-600 disabled:opacity-50">
                ADD PENALTY
              </button>
              <button onClick={() => { if (unlinkedGame()) return; setModal('switch-goalie'); }} disabled={posting}
                className="py-4 rounded-2xl bg-[#003e79] text-white text-sm font-black active:bg-[#002d5a] disabled:opacity-50">
                GOALIES
              </button>
            </div>
            <p className="text-center text-[11px] text-[#6e6e73] font-semibold">Missed something in the {periodLabel} period? Add it here, or tap any line on the sheet below to fix or remove it.</p>
            <button onClick={startPeriod} disabled={posting}
              className={`w-full py-5 rounded-full text-white text-2xl font-black disabled:opacity-50 ${period >= 3 ? 'bg-purple-600 active:bg-purple-700' : 'bg-emerald-600 active:bg-emerald-700'}`}>
              {period >= 3 ? 'START OVERTIME' : `START ${period === 1 ? '2ND' : '3RD'} PERIOD`}
            </button>
            {period >= 3 && (
              <>
                <button onClick={endGame} disabled={posting}
                  className="w-full py-5 rounded-full bg-red-600 text-white text-xl font-black active:bg-red-700 disabled:opacity-50">
                  END GAME
                </button>
                <p className="text-center text-xs text-[#6e6e73] font-semibold">Tied? Start overtime. Otherwise end the game to send final results.</p>
              </>
            )}
            <button onClick={() => postEvent({ eventType: 'period_start', period })} disabled={posting}
              className="w-full py-2.5 rounded-full border-2 border-[#003e79]/40 text-[#003e79] text-sm font-bold active:bg-[#f0f7ff] disabled:opacity-50">
              UNDO - RESUME {periodLabel.toUpperCase()} PERIOD
            </button>
            <button onClick={() => setModal('menu')}
              className="w-full py-3 rounded-full bg-[#003e79] text-white text-sm font-bold active:bg-[#002d5a]">
              More Options ▾
            </button>
          </div>
        )}

        {isFinal && (
          <div className="space-y-3">
            <div className="text-center py-5 bg-[#003e79] text-white rounded-2xl text-xl font-black">FINAL</div>
            {/* Post-final amendments: scorekeepers and directors can add a
                missed goal, penalty, or shot count after the game ends -
                existing lines stay tappable below for edits/removal */}
            <div className="grid grid-cols-3 gap-3">
              <button onClick={openGoal} disabled={posting}
                className="py-4 rounded-2xl bg-emerald-600 text-white text-sm font-black active:bg-emerald-700 disabled:opacity-50">
                ADD GOAL
              </button>
              <button onClick={openPenalty} disabled={posting}
                className="py-4 rounded-2xl bg-amber-500 text-white text-sm font-black active:bg-amber-600 disabled:opacity-50">
                ADD PENALTY
              </button>
              <button onClick={() => { if (unlinkedGame()) return; setShotsPeriod(null); setModal('shots'); }} disabled={posting}
                className="py-4 rounded-2xl bg-[#003e79] text-white text-sm font-black active:bg-[#002d5a] disabled:opacity-50">
                SHOTS
              </button>
            </div>
            <p className="text-center text-[11px] text-[#6e6e73] font-semibold">Forgot something? Add it here, or tap any line on the sheet below to fix or remove it.</p>
            <div className="grid grid-cols-2 gap-3">
              <button onClick={() => setModal('three-stars')}
                className="py-4 rounded-2xl bg-amber-500 text-white text-sm font-bold active:bg-amber-600">
                THREE STARS
              </button>
              <button onClick={() => setModal('goalie')}
                className="py-4 rounded-2xl bg-[#003e79] text-white text-sm font-bold active:bg-[#002d5a]">
                GOALIE STATS
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <button onClick={() => setModal('notes')}
                className="py-3 rounded-2xl bg-[#e8e8ed] text-[#3d3d3d] text-sm font-bold active:bg-[#d2d2d7]">
                Add Note
              </button>
              <a href={`/scores/game?gameId=${gameId}${pin ? `&pin=${pin}` : ''}`} target="_blank"
                className="py-3 rounded-2xl bg-[#e8e8ed] text-[#3d3d3d] text-sm font-bold active:bg-[#d2d2d7] text-center">
                View Sheet
              </a>
            </div>
          </div>
        )}
      {queued > 0 && (
        <div className="mx-1 mb-3 p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-800 text-sm font-semibold flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
          {queued} update{queued !== 1 ? 's' : ''} waiting for signal - keep scoring, everything is saved on this device and will sync automatically.
          {syncing ? ' Syncing…' : ''}
        </div>
      )}
      {postError && (
        <div className="mx-1 mb-3 p-3 rounded-xl bg-red-50 border border-red-300 text-red-700 text-sm font-semibold">
          {postError}
        </div>
      )}
      </div>

      {/* SCORESHEET - GameSheet-style sections, stacked for mobile */}
      <div className="px-4 pb-2">
        {(() => {
          const evs = game.events || [];
          const teams = [
            { id: game.home_team_id, name: game.home_team_name, tag: 'HOME' },
            { id: game.away_team_id, name: game.away_team_name, tag: 'AWAY' },
          ];
          const sortByClock = (a: any, b: any) =>
            (a.period || 0) - (b.period || 0) ||
            // clock counts down: later in the period = smaller time
            (b.game_time || '99:99').localeCompare(a.game_time || '99:99');
          const periods = [1, 2, 3];
          const maxPeriod = Math.max(3, ...evs.map((e: any) => e.period || 0), period || 0);
          for (let p2 = 4; p2 <= maxPeriod; p2++) periods.push(p2);
          const inView = (e: any) => viewPeriod === 'all' || (e.period || 0) === viewPeriod;
          return (
            <div className="space-y-4">
              {/* Period filter - GameSheet-style header tabs */}
              <div className="flex justify-center">
                <div className="inline-flex bg-white border border-[#e8e8ed] rounded-full p-1">
                  {(['all', ...periods] as (number | 'all')[]).map(pv => (
                    <button key={String(pv)} onClick={() => setViewPeriod(pv)}
                      className={`px-4 py-1.5 rounded-full text-xs font-bold transition-colors ${
                        viewPeriod === pv ? 'bg-[#003e79] text-white' : 'text-[#6e6e73]'
                      }`}>
                      {pv === 'all' ? 'All' : pv > 3 ? 'OT' : `P${pv}`}
                    </button>
                  ))}
                </div>
              </div>
              {/* SCORING */}
              <div>
                <p className="text-[10px] font-bold text-[#86868b] uppercase tracking-widest mb-2 text-center">Scoring</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {teams.map(team => {
                    const goals = evs.filter((e: any) => e.event_type === 'goal' && team.id != null && e.team_id === team.id && inView(e)).sort(sortByClock);
                    return (
                      <div key={team.tag} className="bg-white border border-[#e8e8ed] rounded-xl overflow-hidden">
                        <p className="px-3 py-2 text-xs font-bold text-[#003e79] bg-[#f5f5f7]">{team.tag} - {team.name}</p>
                        <table className="w-full text-xs tabular-nums">
                          <thead>
                            <tr className="text-[#86868b] text-[10px] uppercase">
                              <th className="py-1.5 font-bold w-9">Per</th>
                              <th className="py-1.5 font-bold w-13">Time</th>
                              <th className="py-1.5 font-bold w-9">G</th>
                              <th className="py-1.5 font-bold w-9">A</th>
                              <th className="py-1.5 font-bold w-9">A</th>
                              <th className="py-1.5 font-bold w-9">Type</th>
                              <th className="py-1.5 font-bold w-12">Goalie</th>
                              <th className="py-1.5 font-bold w-8"></th>
                              <th className="py-1.5 font-bold w-8"></th>
                            </tr>
                          </thead>
                          <tbody>
                            {goals.length === 0 ? (
                              <tr><td colSpan={9} className="py-3 text-center text-[#c7c7cc]">No goals</td></tr>
                            ) : goals.map((g: any) => (
                              <tr key={g.id} onClick={() => setEditEvent(g)}
                                className="border-t border-[#f5f5f7] text-center font-semibold text-[#1d1d1f] cursor-pointer active:bg-[#f0f7ff]">
                                <td className="py-1.5">{g.period ?? '-'}</td>
                                <td className="py-1.5">{g.game_time || '-'}</td>
                                <td className="py-1.5">{g.jersey_number || '?'}</td>
                                <td className="py-1.5 text-[#6e6e73]">{g.assist1_jersey || ''}</td>
                                <td className="py-1.5 text-[#6e6e73]">{g.assist2_jersey || ''}</td>
                                <td className="py-1.5">{goalStrengthOf(g) ? <span className="text-amber-600 font-bold">{goalStrengthOf(g)}</span> : ''}</td>
                                <td className="py-1.5">{g.goalie_jersey === 'EN' ? <span className="text-amber-600 font-bold">EN</span> : (g.goalie_jersey || '')}</td>
                                <td className="py-1.5">
                                  <button onClick={(ev) => { ev.stopPropagation(); setAnnounceEvent(g); }}
                                    className="text-[#003e79] p-0.5" title="Announcer script">
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M10.34 15.84c-.688-.06-1.386-.09-2.09-.09H7.5a4.5 4.5 0 110-9h.75c.704 0 1.402-.03 2.09-.09m0 9.18c.253.962.584 1.892.985 2.783.247.55.06 1.21-.463 1.511l-.657.38c-.551.318-1.26.117-1.527-.461a20.845 20.845 0 01-1.44-4.282m3.102.069a18.03 18.03 0 01-.59-4.59c0-1.586.205-3.124.59-4.59m0 9.18a23.848 23.848 0 018.835 2.535M10.34 6.66a23.847 23.847 0 008.835-2.535m0 0A23.74 23.74 0 0018.795 3m.38 1.125a23.91 23.91 0 011.014 5.395m-1.014 8.855c-.118.38-.245.754-.38 1.125m.38-1.125a23.91 23.91 0 001.014-5.395m0-3.46c.495.413.811 1.035.811 1.73 0 .695-.316 1.317-.811 1.73" /></svg>
                                  </button>
                                </td>
                                <td className="py-1.5 text-[#00a0cc] text-[10px] font-bold">✎</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* PENALTIES */}
              <div>
                <p className="text-[10px] font-bold text-[#86868b] uppercase tracking-widest mb-2 text-center">Penalties</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {teams.map(team => {
                    const pens = evs.filter((e: any) => e.event_type === 'penalty' && team.id != null && e.team_id === team.id && inView(e)).sort(sortByClock);
                    return (
                      <div key={team.tag} className="bg-white border border-[#e8e8ed] rounded-xl overflow-hidden">
                        <p className="px-3 py-2 text-xs font-bold text-amber-700 bg-amber-50">{team.tag} - {team.name}</p>
                        <table className="w-full text-xs tabular-nums">
                          <thead>
                            <tr className="text-[#86868b] text-[10px] uppercase">
                              <th className="py-1.5 font-bold w-9">Per</th>
                              <th className="py-1.5 font-bold w-8">#</th>
                              <th className="py-1.5 font-bold w-10">Min</th>
                              <th className="py-1.5 font-bold">Penalty</th>
                              <th className="py-1.5 font-bold w-14">Off</th>
                              <th className="py-1.5 font-bold w-14">Out</th>
                              <th className="py-1.5 font-bold w-8"></th>
                              <th className="py-1.5 font-bold w-8"></th>
                            </tr>
                          </thead>
                          <tbody>
                            {pens.length === 0 ? (
                              <tr><td colSpan={8} className="py-3 text-center text-[#c7c7cc]">No penalties</td></tr>
                            ) : pens.map((pe: any) => (
                              <tr key={pe.id} onClick={() => setEditEvent(pe)}
                                className="border-t border-[#f5f5f7] text-center font-semibold text-[#1d1d1f] cursor-pointer active:bg-amber-50">
                                <td className="py-1.5">{pe.period ?? '-'}</td>
                                <td className="py-1.5">{pe.jersey_number === 'COACH' ? 'Coach' : (pe.jersey_number || '?')}</td>
                                <td className="py-1.5">{pe.details === 'game_misconduct' ? '0:00' : pe.penalty_minutes ?? '-'}</td>
                                <td className="py-1.5 text-left text-[11px]">{pe.penalty_type || 'Penalty'}{pe.details === 'game_misconduct' ? ' - Game Misconduct' : pe.details === 'match' ? ' - Match' : ''}</td>
                                <td className="py-1.5">{pe.game_time || '-'}</td>
                                <td className="py-1.5 text-[#6e6e73]">{pe.penalty_end_time || '-'}</td>
                                <td className="py-1.5">
                                  <button onClick={(ev) => { ev.stopPropagation(); setAnnounceEvent(pe); }}
                                    className="text-[#003e79] p-0.5" title="Announcer script">
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M10.34 15.84c-.688-.06-1.386-.09-2.09-.09H7.5a4.5 4.5 0 110-9h.75c.704 0 1.402-.03 2.09-.09m0 9.18c.253.962.584 1.892.985 2.783.247.55.06 1.21-.463 1.511l-.657.38c-.551.318-1.26.117-1.527-.461a20.845 20.845 0 01-1.44-4.282m3.102.069a18.03 18.03 0 01-.59-4.59c0-1.586.205-3.124.59-4.59m0 9.18a23.848 23.848 0 018.835 2.535M10.34 6.66a23.847 23.847 0 008.835-2.535m0 0A23.74 23.74 0 0018.795 3m.38 1.125a23.91 23.91 0 011.014 5.395m-1.014 8.855c-.118.38-.245.754-.38 1.125m.38-1.125a23.91 23.91 0 001.014-5.395m0-3.46c.495.413.811 1.035.811 1.73 0 .695-.316 1.317-.811 1.73" /></svg>
                                  </button>
                                </td>
                                <td className="py-1.5 text-[#00a0cc] text-[10px] font-bold">✎</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* SHOTS */}
              <div>
                <p className="text-[10px] font-bold text-[#86868b] uppercase tracking-widest mb-2 text-center">Shots</p>
                <div className="bg-white border border-[#e8e8ed] rounded-xl overflow-hidden">
                  <table className="w-full text-xs tabular-nums">
                    <thead>
                      <tr className="text-[#86868b] text-[10px] uppercase bg-[#f5f5f7]">
                        <th className="py-2 px-3 font-bold text-left">Team</th>
                        {periods.map(pn => <th key={pn} className="py-2 font-bold w-12">P{pn}</th>)}
                        <th className="py-2 font-bold w-14">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {teams.map(team => {
                        const per = shotsMap[team.id] || {};
                        const total = Object.values(per).reduce((a: number, b: any) => a + (b || 0), 0);
                        return (
                          <tr key={team.tag} className="border-t border-[#f5f5f7] text-center font-semibold text-[#1d1d1f]">
                            <td className="py-2 px-3 text-left text-[11px]">{team.name}</td>
                            {periods.map(pn => <td key={pn} className="py-2">{per[pn] || 0}</td>)}
                            <td className="py-2 font-extrabold text-[#003e79]">{total}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          );
        })()}
      </div>

      {/* EVENT LOG - chronological view, collapsed by default */}
      <div className="flex-1 px-4 pb-6 pt-2">
        <button onClick={() => setShowLog(v => !v)} className="text-[10px] font-bold text-[#86868b] uppercase tracking-widest mb-2">
          {showLog ? '\u25be' : '\u25b8'} Event Log
        </button>
        {showLog && (<>
        {game.events && game.events.length > 0 ? (
          <div className="space-y-2">
            {[...game.events].reverse().map((ev) => {
              const isHome = ev.team_id != null && ev.team_id === game.home_team_id;
              const teamName = ev.team_id == null ? '' : isHome ? game.home_team_name : game.away_team_name;
              return (
                <div key={ev.id} className="bg-white border border-[#e8e8ed] rounded-xl p-3 flex items-center gap-3">
                  <div className="w-12 text-center">
                    <span className="text-[10px] font-bold text-[#86868b]">P{ev.period}</span>
                    {ev.game_time && <span className="block text-[10px] font-bold text-[#003e79] tabular-nums">{ev.game_time}</span>}
                  </div>
                  <div className="flex-1 min-w-0">
                    {ev.event_type === 'goal' && (
                      <p className="text-sm font-bold text-[#1d1d1f] truncate">
                        GOAL{goalStrengthOf(ev) ? ` (${goalStrengthOf(ev)})` : ''} — #{ev.jersey_number || '?'} {teamName}
                        {ev.assist1_jersey && <span className="text-[#6e6e73] font-normal"> (A: #{ev.assist1_jersey}{ev.assist2_jersey ? `, #${ev.assist2_jersey}` : ''})</span>}
                      </p>
                    )}
                    {ev.event_type === 'penalty' && (
                      <p className="text-sm font-bold text-amber-600 truncate">
                        {ev.penalty_type || 'Penalty'} — {ev.jersey_number === 'COACH' ? 'Coach' : `#${ev.jersey_number || '?'}`} {teamName}
                        <span className="text-[#86868b] font-normal"> ({ev.details === 'match' ? 'Match' : ev.details === 'game_misconduct' ? 'Game Misconduct - 0:00' : fmtPenLen(ev.penalty_minutes)}{ev.penalty_end_time ? `, out ${ev.penalty_end_time}` : ''})</span>
                      </p>
                    )}
                    {ev.event_type === 'goalie_return' && <p className="text-sm text-[#003e79] font-semibold">Goalie change — #{ev.jersey_number || '?'} {teamName} now in net</p>}
                    {ev.event_type === 'goalie_pull' && <p className="text-sm text-red-600 font-semibold">Goalie pulled — {teamName} net empty</p>}
                    {ev.event_type === 'period_start' && <p className="text-sm text-[#6e6e73]">Period {ev.period} started</p>}
                    {ev.event_type === 'period_end' && <p className="text-sm text-[#6e6e73]">End of period {ev.period}</p>}
                    {ev.event_type === 'game_start' && <p className="text-sm text-emerald-600 font-semibold">Game started</p>}
                    {ev.event_type === 'game_end' && <p className="text-sm text-red-600 font-semibold">Game ended</p>}
                  </div>
                  {(ev.event_type === 'goal' || ev.event_type === 'penalty' || ev.event_type === 'goalie_pull' || ev.event_type === 'goalie_return') && (
                    <button onClick={() => deleteEvent(ev.id)} className="p-2 rounded-lg active:bg-red-50">
                      <svg className="w-5 h-5 text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-[#86868b] text-center py-8">No events yet</p>
        )}
        </>)}
      </div>

      {/* SHOTS BAR - always-on clicker pinned to the bottom (GameSheet-style):
          one tap per shot, counts toward the current period; tap a period
          number to view/fix an earlier period's count */}
      {canWrite() && !isScheduled && (
        <div className="sticky bottom-0 z-40 mt-auto bg-[#003e79] border-t border-white/15 pl-4 pr-7 pt-0.5 pb-3 shadow-[0_-3px_8px_rgba(0,0,0,0.2)]">
          <p className="text-center text-[8px] font-bold text-white/40 uppercase tracking-widest leading-none pt-0.5">
            Shots on Goal · {pShort(shotsBarPeriod)}
          </p>
          {(!game.home_team_id || !game.away_team_id) ? (
            // A side without a linked team (placeholder label from the schedule)
            // has nowhere to store shots - counting here would tally both rows
            // into the same empty bucket
            <p className="text-center text-[11px] font-semibold text-amber-300 py-1.5">
              Shot counting is off for this game - the real teams have not been linked to it yet. A director can link them on the admin Schedule page.
            </p>
          ) : [{ name: game.home_team_name, id: game.home_team_id }, { name: game.away_team_name, id: game.away_team_id }].map(team => {
            const per = shotsMap[team.id] || {};
            const total = entryPds.reduce((a, pn) => a + (per[pn] || 0), 0);
            const cur = per[shotsBarPeriod] || 0;
            return (
              <div key={team.id} className="flex items-center gap-1.5 py-0.5">
                <p className="flex-1 min-w-0 text-[10px] font-bold text-white truncate leading-tight">{team.name}</p>
                <div className="hidden sm:flex items-center gap-0.5">
                  {entryPds.map(pn => (
                    <button key={pn} onClick={() => { setShotsPeriod(pn); setModal('shots'); }}
                      className="px-1.5 py-1 rounded text-[10px] font-bold tabular-nums text-white/55 active:bg-white/10">
                      {pShort(pn)} <span className="font-black text-white">{per[pn] || 0}</span>
                    </button>
                  ))}
                </div>
                <button onClick={() => { if (unlinkedGame()) return; setShotsPeriod(null); setModal('shots'); }}
                  className="px-1.5 py-1 rounded text-[10px] font-black tabular-nums text-[#7dd3fc] active:bg-white/10 shrink-0">
                  TOT {total}
                </button>
                <button onClick={() => { if (cur > 0) postShots(team.id, shotsBarPeriod, cur - 1); }}
                  aria-label={`Remove shot, ${team.name}`}
                  className="w-8 h-8 rounded-full bg-red-500 text-white text-base font-black flex items-center justify-center active:bg-red-600 shrink-0">−</button>
                <span className="w-7 text-center text-base font-black tabular-nums text-white shrink-0">{cur}</span>
                <button onClick={() => postShots(team.id, shotsBarPeriod, cur + 1)}
                  aria-label={`Add shot, ${team.name}`}
                  className="w-8 h-8 rounded-full bg-emerald-500 text-white text-base font-black flex items-center justify-center active:bg-emerald-600 shrink-0">+</button>
              </div>
            );
          })}
        </div>
      )}

          </>)}
        </div>
      </div>

      {announceEvent && (
        <AnnounceModal event={announceEvent}
          teamName={announceEvent.team_id != null && announceEvent.team_id === game.home_team_id ? game.home_team_name : game.away_team_name}
          players={playersForTeam(announceEvent.team_id)}
          onClose={() => setAnnounceEvent(null)} />
      )}

      {editEvent && (
        <EventEditModal event={editEvent} submitting={posting}
          onClose={() => setEditEvent(null)} onSave={saveEventEdit}
          onDelete={async () => { await deleteEvent(editEvent.id); setEditEvent(null); }} />
      )}

      {/* ==================== GOAL MODAL (with roster) ==================== */}
      {modal === 'goal' && (
        <FullScreenModal title="GOAL" onClose={() => setModal(null)}>
          {renderEntryPeriodPills()}
          {goalStep === 'time' && (
            <ClockTimePicker label="Time of Goal"
              onConfirm={(t) => { setGoalTime(t); setGoalStep('team'); }}
              onSkip={() => { setGoalTime(''); setGoalStep('team'); }} />
          )}
          {goalStep === 'team' && (
            <StepTeamPicker label="Which team scored?" homeName={game.home_team_name} awayName={game.away_team_name}
              onPick={(id) => { setGoalTeamId(id); setGoalStep('player'); }} homeId={game.home_team_id} awayId={game.away_team_id} />
          )}
          {goalStep === 'player' && (
            <PlayerPicker label="Goal Scorer" players={playersForTeam(goalTeamId)}
              onPick={(jersey) => { setGoalJersey(jersey); setGoalStep('assist1'); }}
              showKeypad />
          )}
          {goalStep === 'assist1' && (
            <PlayerPicker label="1st Assist" players={playersForTeam(goalTeamId)} optional
              onPick={(jersey) => { setGoalAssist1(jersey); setGoalStep('assist2'); }}
              onSkip={() => { setGoalAssist1(''); setGoalStep('assist2'); }}
              showKeypad />
          )}
          {goalStep === 'assist2' && (
            <PlayerPicker label="2nd Assist" players={playersForTeam(goalTeamId)} optional
              onPick={(jersey) => { setGoalAssist2(jersey); setGoalStep('goalie'); }}
              onSkip={() => { setGoalAssist2(''); setGoalStep('goalie'); }}
              showKeypad />
          )}
          {goalStep === 'goalie' && (() => {
            // The game LINEUP knows who is actually in net (starting-goalie
            // flag) - roster positions are unreliable at younger ages
            const oppSide = goalTeamId === game.home_team_id ? lineupState?.away : lineupState?.home;
            const lineupGoalies = (oppSide?.players || []).filter((p: any) =>
              p.is_starting_goalie || String(p.position || '').toUpperCase().startsWith('G'));
            const oppPlayers = goalTeamId === game.home_team_id ? awayPlayers : homePlayers;
            const rosterGoalies = oppPlayers.filter(p => (p.position || '').toUpperCase().startsWith('G'));
            const goalies: any[] = lineupGoalies.length > 0 ? lineupGoalies : rosterGoalies;
            // Whoever is in net right now (GOALIES switcher) goes first - the
            // common case is one tap on the highlighted button
            const oppTeamId = goalTeamId === game.home_team_id ? game.away_team_id : game.home_team_id;
            const curJ = currentGoalieFor(oppTeamId);
            const ordered = [...goalies].sort((a: any, b: any) =>
              (curJ != null && String(b.jersey_number) === String(curJ) ? 1 : 0) -
              (curJ != null && String(a.jersey_number) === String(curJ) ? 1 : 0));
            return (
              <div className="w-full">
                <p className="text-center text-lg font-bold text-[#1d1d1f] mb-1">Scored on which goalie?</p>
                <p className="text-center text-xs text-[#86868b] mb-4">This feeds goalie stats. Pick Empty Net if the net was empty.</p>
                <div className="space-y-2">
                  {ordered.map((p: any) => {
                    const inNet = curJ != null && curJ !== 'EN' && String(p.jersey_number) === String(curJ);
                    return (
                      <button key={p.id} onClick={() => { setGoalGoalie(p.jersey_number); setGoalStep('strength'); }}
                        className={`w-full py-4 rounded-2xl text-lg font-bold ${inNet
                          ? 'bg-emerald-600 text-white ring-4 ring-emerald-200 active:bg-emerald-700'
                          : 'bg-[#003e79] text-white active:bg-[#002d5a]'}`}>
                        #{p.jersey_number} {p.first_name} {p.last_name}{inNet ? ' - IN NET' : ''}
                      </button>
                    );
                  })}
                  <button onClick={() => { setGoalGoalie('EN'); setGoalStep('strength'); }}
                    className={`w-full py-4 rounded-2xl text-lg font-bold ${curJ === 'EN'
                      ? 'bg-amber-500 text-white ring-4 ring-amber-200 active:bg-amber-600'
                      : 'bg-amber-500 text-white active:bg-amber-600'}`}>
                    Empty Net{curJ === 'EN' ? ' - NET IS EMPTY NOW' : ''}
                  </button>
                  <button onClick={() => { setGoalGoalie(null); setGoalStep('strength'); }}
                    className="w-full py-3 rounded-xl bg-[#e8e8ed] text-[#3d3d3d] text-sm font-bold active:bg-[#d2d2d7]">
                    Skip
                  </button>
                </div>
              </div>
            );
          })()}
          {goalStep === 'strength' && (
            <div className="w-full">
              <p className="text-center text-lg font-bold text-[#1d1d1f] mb-1">Goal type</p>
              <p className="text-center text-xs text-[#86868b] mb-4">Prints next to the goal on the scoresheet.</p>
              <div className="space-y-2">
                <button onClick={() => submitGoal(goalTime || undefined, goalGoalie, null)}
                  className="w-full py-4 rounded-2xl text-lg font-bold bg-[#003e79] text-white active:bg-[#002d5a]">
                  Even Strength
                </button>
                <button onClick={() => submitGoal(goalTime || undefined, goalGoalie, 'PP')}
                  className="w-full py-4 rounded-2xl text-lg font-bold bg-emerald-600 text-white active:bg-emerald-700">
                  PP - Power Play
                </button>
                <button onClick={() => submitGoal(goalTime || undefined, goalGoalie, 'SH')}
                  className="w-full py-4 rounded-2xl text-lg font-bold bg-purple-600 text-white active:bg-purple-700">
                  SH - Shorthanded
                </button>
                <button onClick={() => submitGoal(goalTime || undefined, goalGoalie, 'EN')}
                  className={`w-full py-4 rounded-2xl text-lg font-bold bg-amber-500 text-white active:bg-amber-600 ${goalGoalie === 'EN' ? 'ring-4 ring-amber-200' : ''}`}>
                  EN - Empty Net
                </button>
              </div>
            </div>
          )}
        </FullScreenModal>
      )}

      {/* ==================== PENALTY MODAL (with roster) ==================== */}
      {modal === 'penalty' && (
        <FullScreenModal title="PENALTY" onClose={() => setModal(null)}>
          {renderEntryPeriodPills()}
          {penaltyStep === 'time' && (
            <ClockTimePicker label="Time of Penalty"
              onConfirm={(t) => { setPenaltyTime(t); setPenaltyStep('team'); }}
              onSkip={() => { setPenaltyTime(''); setPenaltyStep('team'); }} />
          )}
          {penaltyStep === 'team' && (
            <StepTeamPicker label="Which team?" homeName={game.home_team_name} awayName={game.away_team_name}
              onPick={(id) => { setPenaltyTeamId(id); setPenaltyStep('player'); }} homeId={game.home_team_id} awayId={game.away_team_id} />
          )}
          {penaltyStep === 'player' && (
            <PlayerPicker label="Player" players={playersForTeam(penaltyTeamId)}
              onPick={(jersey) => { setPenaltyJersey(jersey); setPenaltyStep('type'); }}
              showKeypad coachOption />
          )}
          {penaltyStep === 'type' && (
            <div className="w-full overflow-y-auto max-h-[75vh]">
              <p className="text-center text-lg font-bold text-[#1d1d1f] mb-3">Select Penalty</p>
              <div className="sticky top-0 z-10 bg-white pb-2 mb-1">
                <div className="relative">
                  <input type="search" inputMode="search" placeholder="Search penalties..."
                    value={penaltySearch} onChange={e => setPenaltySearch(e.target.value)}
                    className="w-full py-3 pl-4 pr-10 rounded-xl border-2 border-[#d2d2d7] text-base focus:border-[#003e79] focus:outline-none" />
                  {penaltySearch && (
                    <button onClick={() => setPenaltySearch('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-[#e8e8ed] text-[#6e6e73] text-sm font-bold">✕</button>
                  )}
                </div>
              </div>
              {(() => {
                // One flat list: severity variants of the same infraction
                // ("Cross-Checking" / "Cross-Checking (Major)") collapse to a
                // single entry - the LENGTH step decides minor vs major now.
                const all = penaltyGroups
                  ? penaltyGroups.flatMap(g => g.items)
                  : [...PENALTIES_MINOR, ...PENALTIES_MAJOR, ...PENALTIES_MISCONDUCT].map(p => ({ code: p.code, name: p.name, min: p.min }));
                const baseName = (n: string) => n.replace(/\s*\((Major|Double|Match|Game)\)\s*$/i, '');
                const byBase = new Map<string, { code: string; name: string; min: number }>();
                for (const it of all) {
                  const b = baseName(it.name);
                  const cur = byBase.get(b);
                  if (!cur || it.min < cur.min) byBase.set(b, { code: it.code, name: b, min: it.min });
                }
                const flat = Array.from(byBase.values()).sort((a, b) => a.name.localeCompare(b.name));
                const q = penaltySearch.trim().toLowerCase();
                const items = q ? flat.filter(p => p.name.toLowerCase().includes(q)) : flat;
                return (
                  <div className="grid grid-cols-2 gap-1.5">
                    {items.map((p) => (
                      <button key={p.code} onClick={() => submitPenalty(p)}
                        className="py-3 px-2 rounded-lg bg-[#f0f7ff] text-[#003e79] text-[13px] font-bold leading-tight active:bg-[#e0efff]">{p.name}</button>
                    ))}
                    {items.length === 0 && <p className="col-span-2 text-center text-sm text-[#86868b] py-6">No penalties match</p>}
                  </div>
                );
              })()}
            </div>
          )}
          {penaltyStep === 'length' && penaltyPick && (
            <div className="w-full">
              <p className="text-center text-lg font-bold text-[#1d1d1f] mb-1">How long?</p>
              <p className="text-center text-xs text-[#86868b] mb-4">{penaltyPick.name || penaltyPick.code} - pick the length the refs assessed</p>
              <div className="grid grid-cols-2 gap-2">
                {PENALTY_LENGTHS.map((len) => {
                  const isDefault = Math.abs(len - (penaltyPick.min || 0)) < 0.01;
                  return (
                    <button key={len} onClick={() => submitPenaltyWithLength(len)}
                      className={`py-4 rounded-2xl text-lg font-black tabular-nums leading-tight ${isDefault
                        ? 'bg-[#003e79] text-white active:bg-[#002d5a] ring-4 ring-[#7dd3fc]'
                        : 'bg-[#f0f7ff] text-[#003e79] active:bg-[#e0efff]'}`}>
                      {fmtPenLen(len)}<span className="block text-[11px] font-bold opacity-70">{PENALTY_LENGTH_TAGS[String(len)]}</span>
                    </button>
                  );
                })}
                <button onClick={() => submitPenaltyWithLength(5, 'match')}
                  className="py-4 rounded-2xl text-lg font-black leading-tight bg-rose-900 text-white active:bg-rose-950">
                  Match<span className="block text-[11px] font-bold opacity-70">Ejection</span>
                </button>
                <button onClick={() => submitPenaltyWithLength(0, 'gm')}
                  className="py-4 rounded-2xl text-lg font-black tabular-nums leading-tight bg-red-600 text-white active:bg-red-700">
                  0:00<span className="block text-[11px] font-bold opacity-80">Game Misconduct</span>
                </button>
              </div>
            </div>
          )}
        </FullScreenModal>
      )}

      {/* ==================== SHOTS MODAL ==================== */}
      {modal === 'shots' && (() => {
        const maxP = Math.max(3, period || 0, ...((game.events || []) as any[]).map((e: any) => e.period || 0));
        const sp = Math.min(Math.max(shotsPeriod ?? (period || 1), 1), maxP);
        const pds: number[] = []; for (let i = 1; i <= maxP; i++) pds.push(i);
        return (
        <FullScreenModal title="SHOT COUNT" onClose={() => setModal(null)}>
          <div className="flex justify-center mb-4">
            <div className="inline-flex bg-[#f5f5f7] rounded-full p-1">
              {pds.map(p2 => (
                <button key={p2} onClick={() => setShotsPeriod(p2)}
                  className={`px-4 py-1.5 rounded-full text-xs font-bold transition-colors ${sp === p2 ? 'bg-[#003e79] text-white' : 'text-[#6e6e73]'}`}>
                  {p2 > 3 ? (p2 === 4 ? 'OT' : `OT${p2 - 3}`) : `P${p2}`}
                </button>
              ))}
            </div>
          </div>
          {[{ name: game.home_team_name, id: game.home_team_id }, { name: game.away_team_name, id: game.away_team_id }].map(team => (
            <div key={team.id} className="w-full bg-[#fafafa] rounded-2xl p-6 mb-4">
              <p className="text-center font-bold text-[#1d1d1f] mb-4">{team.name}</p>
              <div className="flex items-center justify-center gap-6">
                <button onClick={() => { const cur = shotsMap[team.id]?.[sp] || 0; if (cur > 0) postShots(team.id, sp, cur - 1); }}
                  className="w-14 h-14 rounded-full bg-red-500 text-white text-2xl font-black flex items-center justify-center active:bg-red-600">−</button>
                <span className="text-5xl font-black text-[#003e79] w-20 text-center tabular-nums">{shotsMap[team.id]?.[sp] || 0}</span>
                <button onClick={() => { const cur = shotsMap[team.id]?.[sp] || 0; postShots(team.id, sp, cur + 1); }}
                  className="w-14 h-14 rounded-full bg-emerald-600 text-white text-2xl font-black flex items-center justify-center active:bg-emerald-700">+</button>
              </div>
            </div>
          ))}
          <button onClick={() => setModal(null)} className="w-full py-4 rounded-full bg-[#003e79] text-white text-lg font-bold active:bg-[#002d5a]">Done</button>
        </FullScreenModal>
        );
      })()}

      {/* ==================== GOALIE SWITCHER ==================== */}
      {modal === 'switch-goalie' && (
        <FullScreenModal title="GOALIES" onClose={() => setModal(null)}>
          <p className="text-center text-xs text-[#86868b] mb-4">Tap whoever is in net now - new goals point at the right goalie automatically. Use PULL when the net is empty.</p>
          {[
            { name: game.home_team_name, id: game.home_team_id, side: lineupState?.home },
            { name: game.away_team_name, id: game.away_team_id, side: lineupState?.away },
          ].map(team => {
            const cur = currentGoalieFor(team.id);
            const players = (team.side?.players || []).filter((p: any) => p.status !== 'not_playing' && p.status !== 'suspended');
            const goalies = players.filter((p: any) => p.is_starting_goalie || String(p.position || '').toUpperCase().startsWith('G'));
            const skaters = players.filter((p: any) => !goalies.includes(p));
            const curP = cur && cur !== 'EN' ? players.find((p: any) => String(p.jersey_number) === String(cur)) : null;
            const putInNet = (p: any) => postEvent({
              eventType: 'goalie_return', teamId: team.id, jerseyNumber: String(p.jersey_number),
              period: game.period || 1,
              details: `Goalie change - #${p.jersey_number} ${p.first_name || ''} ${p.last_name || ''} now in net`.replace(/\s+/g, ' '),
            });
            return (
              <div key={team.id} className="w-full bg-[#fafafa] rounded-2xl p-4 mb-4">
                <p className="font-bold text-[#1d1d1f]">{team.name}</p>
                <p className={`text-xs font-bold mb-3 ${cur === 'EN' ? 'text-red-600' : 'text-[#6e6e73]'}`}>
                  {cur === 'EN' ? 'NET IS EMPTY - goalie pulled'
                    : cur ? `In net: #${cur}${curP ? ` ${curP.first_name} ${curP.last_name}` : ''}`
                    : 'No goalie set yet - tap one below'}
                </p>
                <div className="space-y-2">
                  {goalies.map((p: any) => {
                    const inNet = cur != null && cur !== 'EN' && String(p.jersey_number) === String(cur);
                    return (
                      <button key={p.id} disabled={posting || inNet} onClick={() => putInNet(p)}
                        className={`w-full py-3.5 rounded-2xl text-base font-bold transition-colors ${inNet
                          ? 'bg-emerald-600 text-white ring-4 ring-emerald-200'
                          : 'bg-[#003e79] text-white active:bg-[#002d5a]'}`}>
                        #{p.jersey_number} {p.first_name} {p.last_name}{inNet ? ' - IN NET' : ''}
                      </button>
                    );
                  })}
                  {goalies.length === 0 && (
                    <p className="text-xs text-[#86868b]">No goalies on this lineup - pick any player below.</p>
                  )}
                  <button disabled={posting || cur === 'EN'}
                    onClick={() => postEvent({ eventType: 'goalie_pull', teamId: team.id, period: game.period || 1, details: 'Goalie pulled - empty net' })}
                    className="w-full py-3 rounded-xl bg-red-50 border-2 border-red-300 text-red-700 text-sm font-bold active:bg-red-100 disabled:opacity-40">
                    PULL GOALIE - EMPTY NET
                  </button>
                  <details>
                    <summary className="text-xs font-bold text-[#003e79] cursor-pointer py-1.5">Someone else is in net (pick any player)</summary>
                    <div className="grid grid-cols-2 gap-1.5 mt-1">
                      {skaters.map((p: any) => (
                        <button key={p.id} disabled={posting} onClick={() => putInNet(p)}
                          className="py-2.5 px-2 rounded-lg bg-[#f0f7ff] text-[#003e79] text-xs font-bold leading-tight active:bg-[#e0efff]">
                          #{p.jersey_number} {p.last_name || p.first_name}
                        </button>
                      ))}
                    </div>
                  </details>
                </div>
              </div>
            );
          })}
          <button onClick={() => setModal(null)} className="w-full py-4 rounded-full bg-[#003e79] text-white text-lg font-bold active:bg-[#002d5a]">Done</button>
        </FullScreenModal>
      )}

      {/* ==================== MORE MENU ==================== */}
      {modal === 'menu' && (
        <FullScreenModal title="MORE OPTIONS" onClose={() => setModal(null)}>
          <div className="w-full space-y-3">
            <MenuBtn label="Switch Goalie" desc="Who is in net / pull the goalie" onClick={() => { if (unlinkedGame()) return; setModal('switch-goalie'); }} />
            <MenuBtn label="Shot Counts" desc="View or fix shots by period" onClick={() => { if (unlinkedGame()) return; setShotsPeriod(null); setModal('shots'); }} />
            <MenuBtn label="Three Stars" desc="Select game stars" onClick={() => setModal('three-stars')} />
            <MenuBtn label="Goalie Stats" desc="Record TOI, saves, GA" onClick={() => setModal('goalie')} />
            <MenuBtn label="Shootout" desc="Record shootout attempts" onClick={() => { setSoTeamId(game.home_team_id); setModal('shootout'); }} />
            <MenuBtn label="Add Note" desc="Timeout, injury, or note" onClick={() => setModal('notes')} />
            <MenuBtn label="Officials" desc="Record game officials" onClick={() => setModal('officials')} />
            <MenuBtn label="View Roster" desc={`${homePlayers.length + awayPlayers.length} players`} onClick={() => setModal('roster')} />
            <a href={`/scores/game?gameId=${gameId}${pin ? `&pin=${pin}` : ''}`} target="_blank"
              className="block w-full py-4 px-4 rounded-2xl bg-[#f5f5f7] text-left active:bg-[#e8e8ed]">
              <p className="text-sm font-bold text-[#1d1d1f]">View Score Sheet</p>
              <p className="text-xs text-[#86868b]">Public game sheet view</p>
            </a>
            {game.status !== 'final' && game.status !== 'scheduled' && (
              <button onClick={() => { setModal(null); endGame(); }} disabled={posting}
                className="block w-full py-4 px-4 rounded-2xl bg-red-50 border border-red-200 text-left active:bg-red-100 disabled:opacity-50">
                <p className="text-sm font-bold text-red-600">End Game</p>
                <p className="text-xs text-red-400">Finalize the score and send results</p>
              </button>
            )}
          </div>
        </FullScreenModal>
      )}

      {/* ==================== THREE STARS MODAL ==================== */}
      {modal === 'three-stars' && (
        <FullScreenModal title="THREE STARS" onClose={() => setModal(null)}>
          <div className="w-full space-y-4">
            {[
              { label: '1st Star ★★★', state: star1, setter: setStar1 },
              { label: '2nd Star ★★', state: star2, setter: setStar2 },
              { label: '3rd Star ★', state: star3, setter: setStar3 },
            ].map(({ label, state, setter }) => (
              <div key={label} className="bg-[#fafafa] rounded-xl p-4">
                <p className="text-sm font-bold text-amber-600 mb-2">{label}</p>
                <div className="grid grid-cols-2 gap-2 mb-2">
                  <button onClick={() => setter({ ...state, teamId: game.home_team_id })}
                    className={`py-2 rounded-lg text-xs font-bold transition-colors ${state.teamId === game.home_team_id ? 'bg-[#003e79] text-white' : 'bg-white border border-[#e8e8ed] text-[#3d3d3d]'}`}>
                    {game.home_team_name}
                  </button>
                  <button onClick={() => setter({ ...state, teamId: game.away_team_id })}
                    className={`py-2 rounded-lg text-xs font-bold transition-colors ${state.teamId === game.away_team_id ? 'bg-[#003e79] text-white' : 'bg-white border border-[#e8e8ed] text-[#3d3d3d]'}`}>
                    {game.away_team_name}
                  </button>
                </div>
                {state.teamId && playersForTeam(state.teamId).length > 0 ? (
                  <select value={state.jersey}
                    onChange={e => {
                      const p = playersForTeam(state.teamId).find(pl => pl.jersey_number === e.target.value);
                      setter({ ...state, jersey: e.target.value, name: p ? `${p.first_name} ${p.last_name}` : '' });
                    }}
                    className="w-full px-3 py-2.5 border border-[#e8e8ed] rounded-lg text-sm bg-white outline-none focus:border-[#003e79]">
                    <option value="">Choose a player...</option>
                    {playersForTeam(state.teamId).map(p => (
                      <option key={p.id} value={p.jersey_number}>#{p.jersey_number} {p.first_name} {p.last_name}</option>
                    ))}
                  </select>
                ) : (
                  <input type="text" placeholder="Jersey #" value={state.jersey}
                    onChange={e => setter({ ...state, jersey: e.target.value })}
                    className="w-full px-3 py-2 border border-[#e8e8ed] rounded-lg text-sm" />
                )}
              </div>
            ))}
            <button onClick={submitThreeStars} disabled={posting || !star1.teamId}
              className="w-full py-4 rounded-full bg-amber-500 text-white text-lg font-bold active:bg-amber-600 disabled:opacity-50">
              Save Three Stars
            </button>
          </div>
        </FullScreenModal>
      )}

      {/* ==================== SHOOTOUT MODAL ==================== */}
      {modal === 'shootout' && (
        <FullScreenModal title="SHOOTOUT" onClose={() => setModal(null)}>
          <div className="w-full space-y-4">
            <div className="text-center">
              <p className="text-xs text-[#86868b] uppercase tracking-widest mb-1">Round {soRound} • Attempt #{soSequence}</p>
              <div className="grid grid-cols-2 gap-2 mb-3">
                <button onClick={() => setSoTeamId(game.home_team_id)}
                  className={`py-3 rounded-xl text-sm font-bold ${soTeamId === game.home_team_id ? 'bg-[#003e79] text-white' : 'bg-[#f5f5f7] text-[#3d3d3d]'}`}>
                  {game.home_team_name}
                </button>
                <button onClick={() => setSoTeamId(game.away_team_id)}
                  className={`py-3 rounded-xl text-sm font-bold ${soTeamId === game.away_team_id ? 'bg-[#003e79] text-white' : 'bg-[#f5f5f7] text-[#3d3d3d]'}`}>
                  {game.away_team_name}
                </button>
              </div>
            </div>

            {soTeamId && playersForTeam(soTeamId).length > 0 ? (
              <div>
                <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest mb-2">Shooter</p>
                <div className="grid grid-cols-5 gap-1">
                  {playersForTeam(soTeamId).filter(p => p.position !== 'G').map(p => (
                    <button key={p.id} onClick={() => setSoJersey(p.jersey_number)}
                      className={`py-2 rounded-lg text-xs font-bold ${soJersey === p.jersey_number ? 'bg-[#003e79] text-white' : 'bg-white border border-[#e8e8ed]'}`}>
                      #{p.jersey_number}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <input type="text" placeholder="Shooter Jersey #" value={soJersey}
                onChange={e => setSoJersey(e.target.value)}
                className="w-full px-4 py-3 border border-[#e8e8ed] rounded-xl text-center text-lg font-bold" />
            )}

            <div className="grid grid-cols-3 gap-3 pt-2">
              <button onClick={() => submitShootout('goal')} disabled={!soJersey || posting}
                className="py-5 rounded-2xl bg-emerald-600 text-white text-base font-black active:bg-emerald-700 disabled:opacity-50">
                GOAL
              </button>
              <button onClick={() => submitShootout('save')} disabled={!soJersey || posting}
                className="py-5 rounded-2xl bg-[#003e79] text-white text-base font-black active:bg-[#002d5a] disabled:opacity-50">
                SAVE
              </button>
              <button onClick={() => submitShootout('miss')} disabled={!soJersey || posting}
                className="py-5 rounded-2xl bg-red-600 text-white text-base font-black active:bg-red-700 disabled:opacity-50">
                MISS
              </button>
            </div>

            {(() => {
              const h = soGoals[game.home_team_id] || 0;
              const a = soGoals[game.away_team_id] || 0;
              const leader = h > a ? game.home_team_name : a > h ? game.away_team_name : null;
              return (
                <>
                  <div className="text-center bg-[#f5f5f7] rounded-xl py-2.5">
                    <p className="text-[10px] font-bold text-[#86868b] uppercase tracking-widest">Shootout Goals</p>
                    <p className="text-lg font-black text-[#1d1d1f]">{game.home_team_name} {h} - {a} {game.away_team_name}</p>
                  </div>
                  {leader ? (
                    <button onClick={() => { setModal(null); postEvent({ eventType: 'game_end' }); }}
                      className="w-full py-4 rounded-2xl bg-gradient-to-r from-[#d4af37] to-[#b8860b] text-white text-base font-black active:brightness-110">
                      END GAME - {leader.toUpperCase()} WIN THE SHOOTOUT
                    </button>
                  ) : (
                    <p className="text-center text-xs text-[#86868b]">Keep shooting until one team leads - the winning goal is added to the final score automatically.</p>
                  )}
                  <div className="flex gap-3">
                    <button onClick={() => setSoRound(r => r + 1)}
                      className="flex-1 py-3 rounded-full bg-[#e8e8ed] text-[#3d3d3d] text-sm font-bold">Next Round</button>
                    <button onClick={() => setModal(null)}
                      className="flex-1 py-3 rounded-full bg-white border border-[#e8e8ed] text-[#3d3d3d] text-sm font-bold">Close</button>
                  </div>
                </>
              );
            })()}
          </div>
        </FullScreenModal>
      )}

      {/* ==================== GOALIE STATS MODAL ==================== */}
      {modal === 'goalie' && (
        <FullScreenModal title="GOALIE STATS" onClose={() => setModal(null)}>
          <div className="w-full space-y-4">
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => setGoalieTeamId(game.home_team_id)}
                className={`py-3 rounded-xl text-sm font-bold ${goalieTeamId === game.home_team_id ? 'bg-[#003e79] text-white' : 'bg-[#f5f5f7] text-[#3d3d3d]'}`}>
                {game.home_team_name}
              </button>
              <button onClick={() => setGoalieTeamId(game.away_team_id)}
                className={`py-3 rounded-xl text-sm font-bold ${goalieTeamId === game.away_team_id ? 'bg-[#003e79] text-white' : 'bg-[#f5f5f7] text-[#3d3d3d]'}`}>
                {game.away_team_name}
              </button>
            </div>

            {goalieTeamId && (
              <>
                {playersForTeam(goalieTeamId).filter(p => p.position === 'G').length > 0 ? (
                  <div className="grid grid-cols-3 gap-2">
                    {playersForTeam(goalieTeamId).filter(p => p.position === 'G').map(p => (
                      <button key={p.id} onClick={() => { setGoalieJersey(p.jersey_number); setGoalieName(`${p.first_name} ${p.last_name}`); }}
                        className={`py-3 rounded-xl text-sm font-bold ${goalieJersey === p.jersey_number ? 'bg-[#003e79] text-white' : 'bg-white border border-[#e8e8ed]'}`}>
                        #{p.jersey_number} {p.last_name}
                      </button>
                    ))}
                  </div>
                ) : (
                  <input type="text" placeholder="Goalie Jersey #" value={goalieJersey}
                    onChange={e => setGoalieJersey(e.target.value)}
                    className="w-full px-4 py-3 border border-[#e8e8ed] rounded-xl text-sm" />
                )}

                <div className="grid grid-cols-3 gap-4">
                  <div className="text-center">
                    <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest mb-2">TOI (min)</p>
                    <div className="flex items-center justify-center gap-2">
                      <button onClick={() => setGoalieToi(t => Math.max(0, t - 1))}
                        className="w-10 h-10 rounded-full bg-red-500 text-white font-bold">−</button>
                      <span className="text-2xl font-black text-[#003e79] w-12 text-center tabular-nums">{goalieToi}</span>
                      <button onClick={() => setGoalieToi(t => t + 1)}
                        className="w-10 h-10 rounded-full bg-emerald-600 text-white font-bold">+</button>
                    </div>
                  </div>
                  <div className="text-center">
                    <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest mb-2">SA</p>
                    <div className="flex items-center justify-center gap-2">
                      <button onClick={() => setGoalieSa(s => Math.max(0, s - 1))}
                        className="w-10 h-10 rounded-full bg-red-500 text-white font-bold">−</button>
                      <span className="text-2xl font-black text-[#003e79] w-12 text-center tabular-nums">{goalieSa}</span>
                      <button onClick={() => setGoalieSa(s => s + 1)}
                        className="w-10 h-10 rounded-full bg-emerald-600 text-white font-bold">+</button>
                    </div>
                  </div>
                  <div className="text-center">
                    <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest mb-2">GA</p>
                    <div className="flex items-center justify-center gap-2">
                      <button onClick={() => setGoalieGa(ga => Math.max(0, ga - 1))}
                        className="w-10 h-10 rounded-full bg-red-500 text-white font-bold">−</button>
                      <span className="text-2xl font-black text-[#003e79] w-12 text-center tabular-nums">{goalieGa}</span>
                      <button onClick={() => setGoalieGa(ga => ga + 1)}
                        className="w-10 h-10 rounded-full bg-emerald-600 text-white font-bold">+</button>
                    </div>
                  </div>
                </div>

                <button onClick={submitGoalieStats} disabled={posting || !goalieJersey}
                  className="w-full py-4 rounded-full bg-[#003e79] text-white text-lg font-bold active:bg-[#002d5a] disabled:opacity-50">
                  Save Goalie Stats
                </button>
              </>
            )}
          </div>
        </FullScreenModal>
      )}

      {/* ==================== NOTES MODAL ==================== */}
      {modal === 'notes' && (
        <FullScreenModal title="GAME NOTE" onClose={() => setModal(null)}>
          <div className="w-full space-y-4">
            <textarea value={noteContent} onChange={e => setNoteContent(e.target.value)}
              placeholder="Timeout, injury, incident, or note..."
              rows={4} className="w-full px-4 py-3 border border-[#e8e8ed] rounded-xl text-sm resize-none" />
            <button onClick={submitNote} disabled={posting || !noteContent.trim()}
              className="w-full py-4 rounded-full bg-[#003e79] text-white text-lg font-bold active:bg-[#002d5a] disabled:opacity-50">
              Save Note
            </button>
          </div>
        </FullScreenModal>
      )}

      {/* ==================== ROSTER MODAL ==================== */}
      {modal === 'roster' && (
        <FullScreenModal title="ROSTERS" onClose={() => setModal(null)}>
          <div className="w-full space-y-4 overflow-y-auto max-h-[75vh]">
            {[{ name: game.home_team_name, players: homePlayers, label: 'Home' }, { name: game.away_team_name, players: awayPlayers, label: 'Away' }].map(team => (
              <div key={team.label}>
                <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest mb-2">{team.name} ({team.label})</p>
                {team.players.length === 0 ? (
                  <p className="text-xs text-[#86868b]">No roster data</p>
                ) : (
                  <div className="bg-white rounded-xl border border-[#e8e8ed] divide-y divide-[#f0f0f0]">
                    {team.players.map(p => (
                      <div key={p.id} className="flex items-center gap-3 px-3 py-2">
                        <span className="text-sm font-bold text-[#003e79] w-8 text-right">#{p.jersey_number}</span>
                        <span className="text-sm text-[#1d1d1f] flex-1">{p.first_name} {p.last_name}</span>
                        <span className="text-xs text-[#86868b]">{p.position}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </FullScreenModal>
      )}

      {/* ==================== OFFICIALS MODAL ==================== */}
      {modal === 'officials' && (
        <OfficialsModal gameId={gameId!} pin={pin!} onClose={() => setModal(null)} onFlash={doFlash} />
      )}
    </div>
  );
}

// ===================== SHARED COMPONENTS =====================

// One bad record (e.g. a malformed signature) crashed the ENTIRE console
// to the site error page. Contain section crashes to a card instead.
class SectionBoundary extends React.Component<{ label: string; children: React.ReactNode }, { failed: boolean }> {
  constructor(props: any) { super(props); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (this.state.failed) {
      return (
        <div className="p-6 bg-amber-50 border-2 border-amber-300 rounded-2xl m-4">
          <p className="text-sm font-bold text-amber-800">This {this.props.label} view could not be displayed.</p>
          <p className="text-xs text-amber-700 mt-1">You can keep scoring - the rest of the console still works. Refresh the page to try again, and tell UHT which game this is so we can fix the data.</p>
        </div>
      );
    }
    return this.props.children as any;
  }
}

function FullScreenModal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 bg-white flex flex-col">
      <div className="bg-gradient-to-r from-[#003e79] via-[#005599] to-[#00ccff] text-white px-4 py-4 flex items-center justify-between shrink-0">
        <button onClick={onClose} className="text-white/80 font-semibold text-sm">Cancel</button>
        <h2 className="text-lg font-black">{title}</h2>
        <div className="w-12" />
      </div>
      <div className="flex-1 flex flex-col justify-start items-center px-6 py-6 overflow-y-auto">
        {children}
      </div>
    </div>
  );
}

function MenuBtn({ label, desc, onClick }: { label: string; desc: string; onClick: () => void }) {
  return (
    <button onClick={onClick} className="w-full py-4 px-4 rounded-2xl bg-[#f5f5f7] text-left active:bg-[#e8e8ed] transition-colors">
      <p className="text-sm font-bold text-[#1d1d1f]">{label}</p>
      <p className="text-xs text-[#86868b]">{desc}</p>
    </button>
  );
}

function ClockTimePicker({ label, onConfirm, onSkip }: { label: string; onConfirm: (t: string) => void; onSkip: () => void }) {
  const [digits, setDigits] = useState('');
  // Digits fill right-to-left like a scoreboard: "812" -> 8:12, "1234" -> 12:34
  const fmt = (d: string) => {
    const p = d.padStart(4, '0');
    return `${String(parseInt(p.slice(0, 2), 10))}:${p.slice(2)}`;
  };
  const valid = digits.length >= 3 && parseInt(digits.padStart(4, '0').slice(2), 10) < 60;
  return (
    <div className="w-full max-w-sm mx-auto">
      <p className="text-center text-lg font-bold text-[#1d1d1f] mb-1">{label}</p>
      <p className="text-center text-xs text-[#86868b] mb-4">Clock reading when it happened (minutes:seconds)</p>
      <div className="text-center text-5xl font-black tabular-nums text-[#003e79] mb-4 tracking-wider">
        {digits ? fmt(digits) : '-:--'}
      </div>
      <div className="grid grid-cols-3 gap-2 mb-3">
        {['1','2','3','4','5','6','7','8','9'].map(n => (
          <button key={n} onClick={() => setDigits(d => (d + n).slice(0, 4))}
            className="py-4 rounded-xl bg-white border border-[#e8e8ed] text-2xl font-bold text-[#1d1d1f] active:bg-[#f5f5f7]">{n}</button>
        ))}
        <button onClick={() => setDigits(d => d.slice(0, -1))}
          className="py-4 rounded-xl bg-white border border-[#e8e8ed] text-xl font-bold text-[#6e6e73] active:bg-[#f5f5f7]">&#9003;</button>
        <button onClick={() => setDigits(d => (d + '0').slice(0, 4))}
          className="py-4 rounded-xl bg-white border border-[#e8e8ed] text-2xl font-bold text-[#1d1d1f] active:bg-[#f5f5f7]">0</button>
        <button onClick={() => setDigits('')}
          className="py-4 rounded-xl bg-white border border-[#e8e8ed] text-sm font-bold text-[#6e6e73] active:bg-[#f5f5f7]">Clear</button>
      </div>
      <button onClick={() => valid && onConfirm(fmt(digits))} disabled={!valid}
        className="w-full py-4 rounded-xl bg-emerald-600 text-white text-lg font-extrabold active:bg-emerald-700 disabled:bg-gray-300 mb-2">
        Confirm Time
      </button>
      <button onClick={onSkip} className="w-full py-3 rounded-xl border border-[#e8e8ed] text-[#6e6e73] text-sm font-semibold">
        Skip (no time)
      </button>
    </div>
  );
}

function StepTeamPicker({ label, homeName, awayName, homeId, awayId, onPick }: {
  label: string; homeName: string; awayName: string; homeId: string; awayId: string; onPick: (id: string) => void;
}) {
  return (
    <div className="w-full space-y-4">
      <p className="text-center text-lg font-bold text-[#1d1d1f] mb-4">{label}</p>
      <button onClick={() => onPick(homeId)}
        className="w-full py-6 rounded-2xl bg-[#003e79] text-white text-lg font-black active:bg-[#002d5a]">{homeName}</button>
      <button onClick={() => onPick(awayId)}
        className="w-full py-6 rounded-2xl bg-[#005599] text-white text-lg font-black active:bg-[#003e79]">{awayName}</button>
    </div>
  );
}

function PlayerPicker({ label, players, onPick, onSkip, optional, showKeypad, coachOption }: {
  label: string; players: RosterPlayer[]; onPick: (jersey: string) => void; onSkip?: () => void; optional?: boolean; showKeypad?: boolean; coachOption?: boolean;
}) {
  const [keypadMode, setKeypadMode] = useState(false);
  const [keypadValue, setKeypadValue] = useState('');

  const coachBtn = coachOption ? (
    <button onClick={() => onPick('COACH')}
      className="w-full mt-3 py-3 rounded-full bg-[#003e79] text-white text-sm font-bold active:bg-[#002d5a]">
      Coach / Bench Penalty
    </button>
  ) : null;

  if (keypadMode || players.length === 0) {
    return (
      <div className="w-full">
        <p className="text-center text-lg font-bold text-[#1d1d1f] mb-1">{label} — Jersey #</p>
        {optional && <p className="text-center text-sm text-[#86868b] mb-4">Optional</p>}
        <JerseyKeypad value={keypadValue} onChange={setKeypadValue}
          onNext={() => onPick(keypadValue)} nextLabel={optional ? 'Add' : 'Next'}
          showSkip={optional} onSkip={onSkip} />
        {coachBtn}
        {players.length > 0 && (
          <button onClick={() => setKeypadMode(false)}
            className="w-full mt-3 py-2 text-sm text-[#003e79] font-semibold">Show Roster</button>
        )}
      </div>
    );
  }

  return (
    <div className="w-full">
      <p className="text-center text-lg font-bold text-[#1d1d1f] mb-1">{label}</p>
      {optional && <p className="text-center text-sm text-[#86868b] mb-2">Optional</p>}
      <div className="grid grid-cols-3 gap-2 max-h-[55vh] overflow-y-auto mb-4">
        {players.map(p => (
          <button key={p.id} onClick={() => onPick(p.jersey_number)}
            className="py-3 px-2 rounded-xl bg-white border border-[#e8e8ed] active:bg-[#f0f7ff] transition-colors text-center">
            <span className="text-lg font-black text-[#003e79]">#{p.jersey_number}</span>
            <p className="text-[10px] text-[#6e6e73] truncate mt-0.5">{p.last_name}</p>
          </button>
        ))}
      </div>
      <div className="flex gap-3">
        {optional && onSkip && (
          <button onClick={onSkip} className="flex-1 py-3 rounded-full bg-[#e8e8ed] text-[#3d3d3d] text-sm font-bold">Skip</button>
        )}
        {showKeypad && (
          <button onClick={() => setKeypadMode(true)} className="flex-1 py-3 rounded-full bg-[#f5f5f7] text-[#3d3d3d] text-sm font-bold">
            Enter # Manually
          </button>
        )}
      </div>
      {coachBtn}
    </div>
  );
}

function JerseyKeypad({ value, onChange, onNext, nextLabel, showSkip, onSkip }: {
  value: string; onChange: (v: string) => void; onNext: () => void; nextLabel: string; showSkip?: boolean; onSkip?: () => void;
}) {
  const press = (n: string) => { if (value.length < 2) onChange(value + n); };
  const backspace = () => onChange(value.slice(0, -1));

  return (
    <div className="w-full space-y-4">
      <div className="text-center py-4 bg-[#fafafa] rounded-xl">
        <p className="text-6xl font-black text-[#003e79] tabular-nums">{value || '—'}</p>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {['1','2','3','4','5','6','7','8','9'].map(n => (
          <button key={n} onClick={() => press(n)}
            className="h-14 rounded-xl bg-white border border-[#e8e8ed] text-xl font-bold text-[#003e79] active:bg-[#f0f7ff]">{n}</button>
        ))}
        <button onClick={backspace} className="h-14 rounded-xl bg-white border border-[#e8e8ed] text-xl font-bold text-red-500 active:bg-red-50">←</button>
        <button onClick={() => press('0')} className="h-14 rounded-xl bg-white border border-[#e8e8ed] text-xl font-bold text-[#003e79] active:bg-[#f0f7ff]">0</button>
        <div />
      </div>
      <div className="flex gap-3">
        {showSkip && <button onClick={onSkip} className="flex-1 py-4 rounded-full bg-[#e8e8ed] text-[#3d3d3d] text-base font-bold">Skip</button>}
        <button onClick={onNext} disabled={!value && !showSkip}
          className="flex-1 py-4 rounded-full bg-[#003e79] text-white text-base font-bold disabled:bg-[#86868b]">{nextLabel}</button>
      </div>
    </div>
  );
}

function OfficialsModal({ gameId, pin, onClose, onFlash }: { gameId: string; pin: string; onClose: () => void; onFlash: (c: string) => void }) {
  const [ref1, setRef1] = useState('');
  const [ref2, setRef2] = useState('');
  const [lines1, setLines1] = useState('');
  const [lines2, setLines2] = useState('');
  const [posting, setPosting] = useState(false);

  // Saving REPLACES the officials list, so the form must open showing what
  // is already recorded - a blank reopen used to wipe referee 1 when the
  // crew came back to add referee 2
  useEffect(() => {
    fetch(`${API_BASE}/scoring/games/${gameId}/lineup-state`)
      .then(r => r.json())
      .then(j => {
        if (!j.success) return;
        const offs = (j.data?.officials || []) as any[];
        const refs = offs.filter(o => o.role === 'referee');
        const lines = offs.filter(o => o.role === 'linesman');
        if (refs[0]) setRef1(refs[0].official_name || '');
        if (refs[1]) setRef2(refs[1].official_name || '');
        if (lines[0]) setLines1(lines[0].official_name || '');
        if (lines[1]) setLines2(lines[1].official_name || '');
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId]);

  const submit = async () => {
    const officials = [
      ref1 && { officialName: ref1, role: 'referee' },
      ref2 && { officialName: ref2, role: 'referee' },
      lines1 && { officialName: lines1, role: 'linesman' },
      lines2 && { officialName: lines2, role: 'linesman' },
    ].filter(Boolean);
    if (officials.length === 0) return;

    setPosting(true);
    try {
      await fetch(`${API_BASE}/scoring/games/${gameId}/officials`, {
        method: 'POST',
        headers: authHeaders(pin),
        body: JSON.stringify({ officials }),
      });
      onFlash('green');
      onClose();
    } catch { onFlash('red'); }
    finally { setPosting(false); }
  };

  const inputCls = "w-full px-4 py-3 border border-[#e8e8ed] rounded-xl text-sm";

  return (
    <FullScreenModal title="OFFICIALS" onClose={onClose}>
      <div className="w-full space-y-4">
        <div>
          <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest mb-2">Referees</p>
          <input placeholder="Referee 1" value={ref1} onChange={e => setRef1(e.target.value)} className={inputCls} />
          <input placeholder="Referee 2" value={ref2} onChange={e => setRef2(e.target.value)} className={inputCls + ' mt-2'} />
        </div>
        <div>
          <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest mb-2">Linesmen</p>
          <input placeholder="Linesman 1" value={lines1} onChange={e => setLines1(e.target.value)} className={inputCls} />
          <input placeholder="Linesman 2" value={lines2} onChange={e => setLines2(e.target.value)} className={inputCls + ' mt-2'} />
        </div>
        <button onClick={submit} disabled={posting || (!ref1 && !ref2 && !lines1 && !lines2)}
          className="w-full py-4 rounded-full bg-[#003e79] text-white text-lg font-bold disabled:opacity-50">
          Save Officials
        </button>
      </div>
    </FullScreenModal>
  );
}

export default function ScoringPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-[#fafafa] flex items-center justify-center">
        <div className="animate-pulse text-[#86868b]">Loading...</div>
      </div>
    }>
      <ScoringPageInner />
    </Suspense>
  );
}

// ═══════════════ GameSheet-style sections ═══════════════

function DetailsSection({ game, gameId, pin, onFlash, warnings, onFix, onDismiss }: {
  game: any; gameId: string; pin: string; onFlash: (c: string) => void;
  warnings: { id: string; text: string; fix: 'visitor' | 'home' }[];
  onFix: (sec: 'visitor' | 'home') => void; onDismiss: (id: string) => void;
}) {
  const [skName, setSkName] = useState(game.scorekeeper_name || '');
  const [skPhone, setSkPhone] = useState(game.scorekeeper_phone || '');
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/scorekeeper-info`, {
        method: 'PUT', headers: authHeaders(pin),
        body: JSON.stringify({ scorekeeperName: skName, scorekeeperPhone: skPhone }),
      });
      const j = await res.json();
      onFlash(j.success ? 'green' : 'red');
    } catch { onFlash('red'); }
    setSaving(false);
  };
  const Row = ({ label, value }: { label: string; value: any }) => (
    <div className="flex items-center justify-between px-4 py-3 border-b border-[#f0f0f2] last:border-0">
      <span className="text-sm text-[#1d1d1f]">{label}</span>
      <span className="text-sm font-semibold text-[#1d1d1f] text-right">{value ?? '—'}</span>
    </div>
  );
  const dt = game.scheduled_time || game.start_time || '';
  // One readable line ("Fri, Oct 16, 2026 at 5:30 PM") from whatever fields exist
  function formatScheduledStart(raw: string, fallbackDate?: string): string {
    const src = raw || fallbackDate || '';
    if (!src) return '—';
    const d = new Date(src.includes('T') || !src.includes(' ') ? src : src.replace(' ', 'T'));
    if (isNaN(d.getTime())) return src;
    const datePart = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const hasTime = /\d{1,2}:\d{2}/.test(src);
    return hasTime ? `${datePart} at ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : datePart;
  }
  return (
    <div className="p-4 space-y-4 max-w-xl">
      {warnings.map(w => (
        <div key={w.id} className="bg-red-50 border-2 border-red-300 rounded-2xl p-4 flex items-start gap-2">
          <div className="flex-1">
            <p className="text-sm font-bold text-red-700">{w.text}</p>
            <p className="text-xs text-red-500 mt-0.5">Coach sign-off is required before every game.</p>
          </div>
          <button onClick={() => onFix(w.fix)}
            className="px-3 py-2 rounded-lg bg-red-600 text-white text-xs font-bold active:bg-red-700 shrink-0">Fix</button>
          <button onClick={() => onDismiss(w.id)} title="Dismiss this warning"
            className="px-3 py-2 rounded-lg bg-white border border-red-300 text-red-500 text-xs font-bold active:bg-red-50 shrink-0">✕</button>
        </div>
      ))}
      <div className="bg-white rounded-2xl border border-[#e8e8ed] overflow-hidden">
        <Row label="Game #" value={game.game_number} />
        <Row label="Division" value={[game.age_group, game.division_level].filter(Boolean).join(' ')} />
        <Row label="Type" value={(game.game_type || 'pool').replace('_', ' ')} />
        <Row label="Scheduled Start" value={formatScheduledStart(dt, game.game_date || game.scheduled_date)} />
        <Row label="Venue" value={game.venue_name} />
        <Row label="Rink" value={game.rink_name} />
        <Row label="Status" value={(game.status || '').replace('_', ' ')} />
      </div>
      <div className="bg-white rounded-2xl border border-[#e8e8ed] p-4 space-y-3">
        <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest">Official Scorekeeper</p>
        <input value={skName} onChange={e => setSkName(e.target.value)} placeholder="Scorekeeper name"
          className="w-full px-4 py-2.5 rounded-xl border border-[#e8e8ed] text-sm outline-none focus:border-[#003e79]" />
        <input value={skPhone} onChange={e => setSkPhone(e.target.value)} placeholder="Scorekeeper phone number" inputMode="tel"
          className="w-full px-4 py-2.5 rounded-xl border border-[#e8e8ed] text-sm outline-none focus:border-[#003e79]" />
        <button onClick={save} disabled={saving}
          className="w-full py-2.5 rounded-xl bg-[#003e79] text-white text-sm font-bold active:bg-[#002d5a] disabled:opacity-50">
          {saving ? 'Saving…' : 'Save Scorekeeper Info'}
        </button>
      </div>
    </div>
  );
}

const STATUS_META: Record<string, { label: string; cls: string; next: string }> = {
  playing: { label: 'Playing', cls: 'bg-emerald-100 text-emerald-700 border-emerald-300', next: 'not_playing' },
  not_playing: { label: 'Not Playing', cls: 'bg-[#e8e8ed] text-[#6e6e73] border-[#d2d2d7]', next: 'suspended' },
  // Coach digital check-in (mobile app) uses 'out' instead of 'not_playing'
  out: { label: 'Out', cls: 'bg-amber-100 text-amber-700 border-amber-300', next: 'playing' },
  suspended: { label: 'Suspended', cls: 'bg-red-100 text-red-700 border-red-300', next: 'playing' },
};
// A status value this console doesn't know must never crash the lineup view
const statusMeta = (status: string | null | undefined) =>
  STATUS_META[status || 'playing'] || { label: status || '?', cls: 'bg-[#e8e8ed] text-[#6e6e73] border-[#d2d2d7]', next: 'playing' };

function LineupSection({ label, teamName, side, gameId, pin, onChanged, onFlash }: {
  label: string; teamName: string; side: any; gameId: string; pin: string; onChanged: () => void; onFlash: (c: string) => void;
}) {
  const [signing, setSigning] = useState(false);
  const [showSign, setShowSign] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [editPlayer, setEditPlayer] = useState<any | 'new' | null>(null);
  const players = side?.players || [];
  const coaches = side?.coaches || [];
  const signoff = side?.signoff;
  const playing = players.filter((p: any) => (p.status || 'playing') === 'playing').length;

  const hdrs = authHeaders(pin);

  const setStatus = async (p: any, next: string) => {
    setBusyId(p.id);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/lineups/${p.id}`, {
        method: 'PUT', headers: hdrs, body: JSON.stringify({ status: next }),
      });
      const j = await res.json();
      if (j.success) onChanged(); else onFlash('red');
    } catch { onFlash('red'); }
    setBusyId('');
  };

  const setStartingGoalie = async (p: any) => {
    setBusyId(p.id);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/lineups/${p.id}`, {
        method: 'PUT', headers: hdrs, body: JSON.stringify({ isStartingGoalie: !p.is_starting_goalie }),
      });
      const j = await res.json();
      if (j.success) onChanged(); else onFlash('red');
    } catch { onFlash('red'); }
    setBusyId('');
  };

  const signOff = async (name: string, signature: string | null) => {
    if (!side?.teamId || name.trim().length < 2) return;
    setSigning(true);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/teams/${side.teamId}/roster-signoff`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ name: name.trim(), signature }),
      });
      const j = await res.json();
      if (j.success) { setShowSign(false); onChanged(); onFlash('green'); } else onFlash('red');
    } catch { onFlash('red'); }
    setSigning(false);
  };

  const savePlayer = async (fields: { jersey: string; first: string; last: string; position: string }) => {
    setSigning(true);
    try {
      const res = editPlayer === 'new'
        ? await fetch(`${API_BASE}/scoring/games/${gameId}/lineups`, {
            method: 'POST', headers: hdrs,
            body: JSON.stringify({ teamId: side.teamId, firstName: fields.first, lastName: fields.last, jerseyNumber: fields.jersey, position: fields.position }),
          })
        : await fetch(`${API_BASE}/scoring/games/${gameId}/lineups/${editPlayer.id}`, {
            method: 'PUT', headers: hdrs,
            body: JSON.stringify({ firstName: fields.first, lastName: fields.last, jerseyNumber: fields.jersey, position: fields.position }),
          });
      const j = await res.json();
      if (j.success) { setEditPlayer(null); onChanged(); onFlash('green'); } else onFlash('red');
    } catch { onFlash('red'); }
    setSigning(false);
  };

  const [removeArmed, setRemoveArmed] = useState(false);
  const removePlayer = async () => {
    if (editPlayer === 'new' || !editPlayer) return;
    // Two-tap confirm - native confirm() is unsafe in the kiosk WebView
    if (!removeArmed) { setRemoveArmed(true); setTimeout(() => setRemoveArmed(false), 4000); return; }
    setRemoveArmed(false);
    setSigning(true);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/lineups/${editPlayer.id}`, { method: 'DELETE', headers: hdrs });
      const j = await res.json();
      if (j.success) { setEditPlayer(null); onChanged(); onFlash('green'); } else onFlash('red');
    } catch { onFlash('red'); }
    setSigning(false);
  };

  return (
    <div className="p-4 space-y-4 max-w-2xl">
      <div>
        <p className="text-[10px] font-bold text-[#86868b] uppercase tracking-widest">{label} Lineup</p>
        <h2 className="text-lg font-extrabold text-[#1d1d1f]">{teamName}</h2>
      </div>

      {/* Coaches */}
      <div className="bg-white rounded-2xl border border-[#e8e8ed] p-4">
        <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest mb-2">Coaches</p>
        {coaches.length === 0 ? (
          <p className="text-sm text-[#86868b]">No coaches on file for this team.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {coaches.map((tc: any, i: number) => (
              <span key={i} className="px-3 py-1.5 bg-[#f0f7ff] text-[#003e79] rounded-full text-sm font-semibold">
                {tc.name || 'Coach'}{tc.role && tc.role !== 'head' ? ` (${tc.role})` : ''}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Coach sign-off — required before every game */}
      {signoff ? (
        <div className="bg-emerald-50 border-2 border-emerald-300 rounded-2xl p-4">
          <div className="flex items-center gap-3">
            <span className="w-9 h-9 rounded-full bg-emerald-500 text-white text-lg font-black flex items-center justify-center shrink-0">✓</span>
            <div>
              <p className="text-sm font-bold text-emerald-800">Roster signed off by {signoff.coach_name}</p>
              <p className="text-xs text-emerald-700">{signoff.signed_off_at ? new Date(signoff.signed_off_at + 'Z').toLocaleString() : ''}</p>
            </div>
          </div>
          {typeof signoff.signature_data === 'string' && signoff.signature_data.startsWith('data:image') && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={signoff.signature_data} alt="Coach signature" className="mt-3 h-16 bg-white rounded-xl border border-emerald-200 px-3" />
          )}
          {typeof signoff.signature_data === 'string' && signoff.signature_data.startsWith('strokes:') && (() => {
            try {
              const sig = JSON.parse(signoff.signature_data.slice(8));
              return (
                <svg viewBox={`0 0 ${sig.w} ${sig.h}`} className="mt-3 h-16 bg-white rounded-xl border border-emerald-200 px-3">
                  {(sig.s || []).map((st: number[], i: number) => (
                    <polyline key={i} fill="none" stroke="#13294b" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"
                      points={st.reduce((acc: string[], v: number, idx: number) => { if (idx % 2 === 0) acc.push(`${v},${st[idx + 1]}`); return acc; }, [] as string[]).join(' ')} />
                  ))}
                </svg>
              );
            } catch { return null; }
          })()}
        </div>
      ) : (
        <div className="bg-amber-50 border-2 border-amber-400 rounded-2xl p-4 space-y-3">
          <p className="text-sm font-bold text-amber-800">Coach must sign off on this roster before the game</p>
          <p className="text-xs text-amber-700">Hand the device to the coach. Signing confirms the lineup below is correct: who is playing, who is not, and the starting goalie.</p>
          <button onClick={() => setShowSign(true)}
            className="w-full py-3 rounded-xl bg-amber-500 text-white text-sm font-black active:bg-amber-600">
            SIGN OFF ON ROSTER
          </button>
        </div>
      )}

      {showSign && (
        <SignOffModal teamName={teamName} submitting={signing} onClose={() => setShowSign(false)} onSubmit={signOff}
          defaultName={(coaches.find((tc: any) => tc.role === 'head') || coaches[0])?.name || ''} />
      )}
      {editPlayer !== null && (
        <PlayerEditModal
          player={editPlayer === 'new' ? null : editPlayer}
          submitting={signing}
          onClose={() => setEditPlayer(null)}
          onSave={savePlayer}
          onRemove={editPlayer === 'new' ? undefined : removePlayer}
          removeArmed={removeArmed}
        />
      )}

      {/* Players */}
      <div className="bg-white rounded-2xl border border-[#e8e8ed] overflow-hidden">
        <div className="px-4 py-2.5 bg-[#f5f5f7] flex items-center justify-between gap-2">
          <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest">Players</p>
          <div className="flex items-center gap-3">
            <button onClick={() => setEditPlayer('new')} className="text-xs font-bold text-[#003e79]">+ Add Player</button>
            <p className="text-xs font-bold text-[#003e79]">{playing} of {players.length} playing</p>
          </div>
        </div>
        {players.length === 0 ? (
          <p className="text-sm text-[#86868b] p-4">No roster online for this team - players will appear here once the team's roster is uploaded on ultimatetournaments.com.</p>
        ) : players.map((p: any) => {
          const st = statusMeta(p.status);
          const isGoalie = (p.position || '').toUpperCase().startsWith('G');
          return (
            <div key={p.id} className={`px-4 py-2.5 border-t border-[#f5f5f7] flex items-center gap-3 ${busyId === p.id ? 'opacity-50' : ''}`}>
              <span className="w-8 text-center text-sm font-black text-[#003e79] tabular-nums">{p.jersey_number}</span>
              <button onClick={() => setEditPlayer(p)} className="flex-1 min-w-0 text-left">
                <p className="text-sm font-semibold text-[#1d1d1f] truncate">{p.first_name} {p.last_name}</p>
                <p className="text-[10px] text-[#86868b] font-semibold">{p.position || 'F'}{p.is_starting_goalie ? ' · STARTING GOALIE' : ''} · tap to edit</p>
              </button>
              {isGoalie && (
                <button onClick={() => setStartingGoalie(p)}
                  className={`text-[10px] font-bold px-2 py-1.5 rounded-lg border ${p.is_starting_goalie
                    ? 'bg-[#003e79] text-white border-[#003e79]'
                    : 'bg-white text-[#6e6e73] border-[#d2d2d7]'}`}>
                  {p.is_starting_goalie ? '★ Starter' : 'Set Starter'}
                </button>
              )}
              <select value={p.status || 'playing'} onChange={e => setStatus(p, e.target.value)}
                className={`text-xs font-bold pl-3 pr-6 py-1.5 rounded-full border ${st.cls} appearance-none bg-no-repeat bg-[right_8px_center]`}
                style={{ backgroundImage: "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='8' height='6'><path d='M0 0l4 6 4-6z' fill='%236e6e73'/></svg>\")" }}>
                <option value="playing">Playing</option>
                <option value="not_playing">Not Playing</option>
                {(p.status === 'out' || !(p.status in STATUS_META) && p.status) ? <option value={p.status}>{statusMeta(p.status).label}</option> : null}
                <option value="suspended">Suspended</option>
              </select>
            </div>
          );
        })}
      </div>
      <p className="text-[11px] text-[#86868b] px-1">Suspended and Not Playing players are scratched from this game only. Tap a player's name to edit their number, name, or position.</p>
    </div>
  );
}

function PostGameSection({ gameId, pin, lineupState, onChanged, setModal, isFinal, onFlash }: {
  gameId: string; pin: string; lineupState: any; onChanged: () => void;
  setModal: (m: any) => void; isFinal: boolean; onFlash: (c: string) => void;
}) {
  const [refName, setRefName] = useState('');
  const [refRole, setRefRole] = useState('referee');
  const [signName, setSignName] = useState('');
  const [signNumber, setSignNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const officials = lineupState?.officials || [];
  const signoffs: any[] = lineupState?.officialsSignoffs
    || (lineupState?.officialsSignoff ? [{ id: 'legacy', ...lineupState.officialsSignoff, signed_at: lineupState.officialsSignoff.at }] : []);
  const hdrs = authHeaders(pin);

  const addOfficial = async () => {
    if (refName.trim().length < 2) return;
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/officials`, {
        method: 'POST', headers: hdrs,
        body: JSON.stringify({ officials: [{ officialName: refName.trim(), role: refRole }] }),
      });
      const j = await res.json();
      if (j.success) { setRefName(''); onChanged(); onFlash('green'); } else onFlash('red');
    } catch { onFlash('red'); }
    setBusy(false);
  };

  const signOff = async () => {
    if (signName.trim().length < 2) return;
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/scoring/games/${gameId}/officials-signoff`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ name: signName.trim(), usaHockeyNumber: signNumber.trim() || null }),
      });
      const j = await res.json();
      if (j.success) { setSignName(''); setSignNumber(''); onChanged(); onFlash('green'); } else onFlash('red');
    } catch { onFlash('red'); }
    setBusy(false);
  };

  return (
    <div className="p-4 space-y-4 max-w-2xl">
      <div>
        <p className="text-[10px] font-bold text-[#86868b] uppercase tracking-widest">Officials / Post Game</p>
      </div>

      {/* Officials */}
      <div className="bg-white rounded-2xl border border-[#e8e8ed] p-4 space-y-3">
        <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest">Game Officials</p>
        {officials.length === 0 ? (
          <p className="text-sm text-[#86868b]">No officials recorded yet.</p>
        ) : (
          <div className="space-y-1.5">
            {officials.map((o: any) => (
              <div key={o.id} className="flex items-center gap-2 text-sm">
                <span className="font-semibold text-[#1d1d1f]">{o.official_name}</span>
                <span className="text-xs text-[#86868b] capitalize">{o.role}</span>
              </div>
            ))}
          </div>
        )}
        <div className="flex gap-2">
          <input value={refName} onChange={e => setRefName(e.target.value)} placeholder="Official's name"
            className="flex-1 px-3 py-2.5 rounded-xl border border-[#e8e8ed] text-sm outline-none focus:border-[#003e79]" />
          <select value={refRole} onChange={e => setRefRole(e.target.value)}
            className="px-2 py-2.5 rounded-xl border border-[#e8e8ed] text-sm bg-white">
            <option value="referee">Referee</option>
            <option value="linesman">Linesman</option>
          </select>
        </div>
        <button onClick={addOfficial} disabled={busy || refName.trim().length < 2}
          className="w-full py-2.5 rounded-xl bg-[#003e79] text-white text-sm font-bold active:bg-[#002d5a] disabled:opacity-40">
          Add Official
        </button>
      </div>

      {/* Post-game extras */}
      <div className="grid grid-cols-3 gap-2">
        <button onClick={() => setModal('three-stars')} className="py-3 rounded-xl bg-amber-500 text-white text-xs font-bold active:bg-amber-600">Three Stars</button>
        <button onClick={() => setModal('goalie')} className="py-3 rounded-xl bg-[#003e79] text-white text-xs font-bold active:bg-[#002d5a]">Goalie Stats</button>
        <button onClick={() => setModal('notes')} className="py-3 rounded-xl bg-[#e8e8ed] text-[#3d3d3d] text-xs font-bold active:bg-[#d2d2d7]">Add Note</button>
      </div>

      {/* Officials sign-off — every ref on the game can sign */}
      {signoffs.length > 0 && (
        <div className="bg-emerald-50 border-2 border-emerald-300 rounded-2xl p-4 space-y-2">
          {signoffs.map((s: any) => (
            <div key={s.id} className="flex items-center gap-3">
              <span className="w-9 h-9 rounded-full bg-emerald-500 text-white text-lg font-black flex items-center justify-center shrink-0">✓</span>
              <div>
                <p className="text-sm font-bold text-emerald-800">Signed off by {s.name}{s.usa_hockey_number ? ` (USA Hockey #${s.usa_hockey_number})` : ''}</p>
                <p className="text-xs text-emerald-700">{s.signed_at ? new Date(s.signed_at + 'Z').toLocaleString() : ''}</p>
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="bg-white border-2 border-[#e8e8ed] rounded-2xl p-4 space-y-3">
        <p className="text-sm font-bold text-[#1d1d1f]">{signoffs.length > 0 ? "Add another official's sign-off" : "Official's post-game sign-off"}</p>
        <p className="text-xs text-[#6e6e73]">{signoffs.length > 0
          ? 'Each official working the game can add their own sign-off.'
          : 'After the game, the referee reviews the scoresheet and signs off that the score, goals, and penalties are correct.'}</p>
        <input value={signName} onChange={e => setSignName(e.target.value)} placeholder="Official's full name"
          className="w-full px-4 py-2.5 rounded-xl border border-[#e8e8ed] text-sm outline-none focus:border-[#003e79]" />
        <input value={signNumber} onChange={e => setSignNumber(e.target.value)} placeholder="USA Hockey number" inputMode="numeric"
          className="w-full px-4 py-2.5 rounded-xl border border-[#e8e8ed] text-sm outline-none focus:border-[#003e79]" />
        <button onClick={signOff} disabled={busy || signName.trim().length < 2}
          className="w-full py-3 rounded-xl bg-[#003e79] text-white text-sm font-black active:bg-[#002d5a] disabled:opacity-40">
          {signoffs.length > 0 ? 'ADD SIGN-OFF' : 'SIGN OFF ON GAME'}
        </button>
      </div>

      <a href={`/scores/game?gameId=${gameId}${pin ? `&pin=${pin}` : ''}`} target="_blank"
        className="block text-center py-3 rounded-xl bg-[#e8e8ed] text-[#3d3d3d] text-sm font-bold active:bg-[#d2d2d7]">
        View Full Scoresheet
      </a>
      {isFinal && <p className="text-xs text-emerald-700 font-semibold text-center">This game is final. The scoresheet has been sent to both teams' coaches and managers.</p>}
    </div>
  );
}

// Coach signs the roster with their finger; the drawn signature is stored on
// the game record and printed on the scoresheet.
function SignOffModal({ teamName, submitting, onClose, onSubmit, defaultName }: {
  teamName: string; submitting: boolean; onClose: () => void;
  onSubmit: (name: string, signature: string | null) => void;
  defaultName?: string;
}) {
  // Pre-filled with the team's head coach; fully editable for whoever is signing
  const [name, setName] = useState(defaultName || '');
  const [hasInk, setHasInk] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const w = c.offsetWidth;
    const h = 170;
    c.width = w * dpr;
    c.height = h * dpr;
    const ctx = c.getContext('2d')!;
    ctx.scale(dpr, dpr);
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#003e79';
  }, []);

  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const down = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    drawing.current = true;
    canvasRef.current!.setPointerCapture(e.pointerId);
    const ctx = canvasRef.current!.getContext('2d')!;
    const p = pos(e);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + 0.1, p.y + 0.1);
    ctx.stroke();
    setHasInk(true);
  };
  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    e.preventDefault();
    const ctx = canvasRef.current!.getContext('2d')!;
    const p = pos(e);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  };
  const up = () => { drawing.current = false; };
  const clear = () => {
    const c = canvasRef.current!;
    c.getContext('2d')!.clearRect(0, 0, c.width, c.height);
    setHasInk(false);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-6">
      <div className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl p-5 space-y-4">
        <div>
          <h3 className="text-lg font-extrabold text-[#1d1d1f]">Coach Roster Sign-Off</h3>
          <p className="text-sm text-[#6e6e73] mt-1">
            Coach: by signing below you confirm the {teamName} lineup for this game is correct - who is playing, who is not, and the starting goalie.
          </p>
        </div>
        <input value={name} onChange={e => setName(e.target.value)} placeholder="Coach full name"
          className="w-full px-4 py-3 rounded-xl border border-[#e8e8ed] text-base outline-none focus:border-[#003e79]" />
        <div>
          <div className="flex items-center justify-between mb-1">
            <p className="text-xs font-bold text-[#86868b] uppercase tracking-widest">Sign with your finger</p>
            <button onClick={clear} className="text-xs font-bold text-[#003e79]">Clear</button>
          </div>
          <canvas ref={canvasRef}
            onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
            className="w-full h-[170px] rounded-xl border-2 border-dashed border-[#d2d2d7] bg-[#fafafa]"
            style={{ touchAction: 'none' }} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <button onClick={onClose} disabled={submitting}
            className="py-3 rounded-xl bg-[#e8e8ed] text-[#3d3d3d] text-sm font-bold active:bg-[#d2d2d7]">Cancel</button>
          <button onClick={() => onSubmit(name, hasInk ? canvasRef.current!.toDataURL('image/png') : null)}
            disabled={submitting || name.trim().length < 2 || !hasInk}
            className="py-3 rounded-xl bg-[#003e79] text-white text-sm font-black active:bg-[#002d5a] disabled:opacity-40">
            {submitting ? 'Signing…' : 'CONFIRM SIGN-OFF'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Edit a lineup player (name/number/position), add a new one, or remove one
// from this game. Name and number fixes flow through to the team roster.
function PlayerEditModal({ player, submitting, onClose, onSave, onRemove, removeArmed }: {
  player: any | null; submitting: boolean; onClose: () => void;
  onSave: (fields: { jersey: string; first: string; last: string; position: string }) => void;
  onRemove?: () => void;
  removeArmed?: boolean;
}) {
  const [jersey, setJersey] = useState(player?.jersey_number || '');
  const [first, setFirst] = useState(player?.first_name || '');
  const [last, setLast] = useState(player?.last_name || '');
  const [position, setPosition] = useState((player?.position || 'F').toUpperCase().startsWith('G') ? 'G' : (player?.position || 'F').toUpperCase().startsWith('D') ? 'D' : 'F');
  const valid = jersey.trim().length > 0 && first.trim().length > 0 && last.trim().length > 0;

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-6">
      <div className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl p-5 space-y-4">
        <h3 className="text-lg font-extrabold text-[#1d1d1f]">{player ? 'Edit Player' : 'Add Player'}</h3>
        <div className="grid grid-cols-4 gap-3">
          <input value={jersey} onChange={e => setJersey(e.target.value)} placeholder="#" inputMode="numeric" maxLength={3}
            className="col-span-1 px-3 py-3 rounded-xl border border-[#e8e8ed] text-base text-center font-bold outline-none focus:border-[#003e79]" />
          <select value={position} onChange={e => setPosition(e.target.value)}
            className="col-span-3 px-3 py-3 rounded-xl border border-[#e8e8ed] text-base bg-white outline-none focus:border-[#003e79]">
            <option value="F">Forward</option>
            <option value="D">Defense</option>
            <option value="G">Goalie</option>
          </select>
        </div>
        <input value={first} onChange={e => setFirst(e.target.value)} placeholder="First name"
          className="w-full px-4 py-3 rounded-xl border border-[#e8e8ed] text-base outline-none focus:border-[#003e79]" />
        <input value={last} onChange={e => setLast(e.target.value)} placeholder="Last name"
          className="w-full px-4 py-3 rounded-xl border border-[#e8e8ed] text-base outline-none focus:border-[#003e79]" />
        <div className="grid grid-cols-2 gap-3">
          <button onClick={onClose} disabled={submitting}
            className="py-3 rounded-xl bg-[#e8e8ed] text-[#3d3d3d] text-sm font-bold active:bg-[#d2d2d7]">Cancel</button>
          <button onClick={() => onSave({ jersey: jersey.trim(), first: first.trim(), last: last.trim(), position })}
            disabled={submitting || !valid}
            className="py-3 rounded-xl bg-[#003e79] text-white text-sm font-black active:bg-[#002d5a] disabled:opacity-40">
            {submitting ? 'Saving…' : 'Save'}
          </button>
        </div>
        {onRemove && (
          <button onClick={onRemove} disabled={submitting}
            className={`w-full py-2.5 rounded-xl text-sm font-bold active:bg-red-100 ${removeArmed ? 'bg-red-600 text-white border border-red-700' : 'bg-red-50 border border-red-200 text-red-600'}`}>
            {removeArmed ? 'Tap again to confirm removal' : 'Remove from this game'}
          </button>
        )}
      </div>
    </div>
  );
}

// Edit a recorded goal or penalty line: numbers, time, period, goalie (goals)
// or minutes (penalties). Delete lives here too.
function EventEditModal({ event, submitting, onClose, onSave, onDelete }: {
  event: any; submitting: boolean; onClose: () => void;
  onSave: (fields: any) => void; onDelete: () => void;
}) {
  const isGoal = event.event_type === 'goal';
  const [jersey, setJersey] = useState(event.jersey_number || '');
  const [a1, setA1] = useState(event.assist1_jersey || '');
  const [a2, setA2] = useState(event.assist2_jersey || '');
  const [goalie, setGoalie] = useState(event.goalie_jersey || '');
  const [mins, setMins] = useState(String(event.penalty_minutes ?? ''));
  const [periodV, setPeriodV] = useState(String(event.period || 1));
  const [time, setTime] = useState(event.game_time || '');
  const [strength, setStrength] = useState(['PP', 'SH', 'EN'].includes(String(event.details || '').toUpperCase()) ? String(event.details).toUpperCase() : 'EV');
  const [endTime, setEndTime] = useState(event.penalty_end_time || '');

  const timeOk = time === '' || /^\d{1,2}:\d{2}$/.test(time);
  const endTimeOk = endTime === '' || /^\d{1,2}:\d{2}$/.test(endTime);
  const field = "w-full px-3 py-2.5 rounded-xl border border-[#e8e8ed] text-sm outline-none focus:border-[#003e79]";
  const label = "text-[10px] font-bold text-[#86868b] uppercase tracking-widest mb-1 block";

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-6">
      <div className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl p-5 space-y-4">
        <h3 className="text-lg font-extrabold text-[#1d1d1f]">
          Edit {isGoal ? 'Goal' : `Penalty${event.penalty_type ? ` - ${event.penalty_type}` : ''}`}
        </h3>
        <div className="grid grid-cols-3 gap-3">
          <div>
            <span className={label}>{isGoal ? 'Scorer #' : 'Player #'}</span>
            <input value={jersey} onChange={e => setJersey(e.target.value)} inputMode="numeric" className={field} />
          </div>
          <div>
            <span className={label}>Period</span>
            <select value={periodV} onChange={e => setPeriodV(e.target.value)} className={`${field} bg-white`}>
              <option value="1">1</option><option value="2">2</option><option value="3">3</option><option value="4">OT</option>
            </select>
          </div>
          <div>
            <span className={label}>Time (mm:ss)</span>
            <input value={time} onChange={e => setTime(e.target.value)} placeholder="12:34" inputMode="numeric"
              className={`${field} ${timeOk ? '' : 'border-red-400'}`} />
          </div>
        </div>
        {isGoal ? (
          <>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <span className={label}>Assist 1 #</span>
                <input value={a1} onChange={e => setA1(e.target.value)} inputMode="numeric" className={field} />
              </div>
              <div>
                <span className={label}>Assist 2 #</span>
                <input value={a2} onChange={e => setA2(e.target.value)} inputMode="numeric" className={field} />
              </div>
              <div>
                <span className={label}>Goalie # / EN</span>
                <input value={goalie} onChange={e => setGoalie(e.target.value)} placeholder="EN" className={field} />
              </div>
            </div>
            <div>
              <span className={label}>Goal Type</span>
              <div className="grid grid-cols-4 gap-2">
                {(['EV', 'PP', 'SH', 'EN'] as const).map(s => (
                  <button key={s} onClick={() => setStrength(s)}
                    className={`py-2.5 rounded-xl text-sm font-bold border ${strength === s
                      ? 'bg-[#003e79] text-white border-[#003e79]'
                      : 'bg-white text-[#3d3d3d] border-[#e8e8ed] active:bg-[#f5f5f7]'}`}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <span className={label}>Length</span>
              <select value={mins} onChange={e => setMins(e.target.value)} className={`${field} bg-white`}>
                {!PENALTY_LENGTHS.some(l => String(l) === mins) && mins !== '' && <option value={mins}>{fmtPenLen(mins)}</option>}
                {PENALTY_LENGTHS.map(l => <option key={l} value={String(l)}>{fmtPenLen(l)} ({PENALTY_LENGTH_TAGS[String(l)]})</option>)}
              </select>
            </div>
            <div>
              <span className={label}>Time out of box</span>
              <input value={endTime} onChange={e => setEndTime(e.target.value)} placeholder="9:13" inputMode="numeric"
                className={`${field} ${endTimeOk ? '' : 'border-red-400'}`} />
              <p className="text-[10px] text-[#86868b] mt-1">Set automatically from the length - change it if a goal let the player out early.</p>
            </div>
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <button onClick={onClose} disabled={submitting}
            className="py-3 rounded-xl bg-[#e8e8ed] text-[#3d3d3d] text-sm font-bold active:bg-[#d2d2d7]">Cancel</button>
          <button disabled={submitting || !timeOk || !endTimeOk}
            onClick={() => onSave(isGoal
              ? { jerseyNumber: jersey || null, assist1Jersey: a1 || null, assist2Jersey: a2 || null, goalieJersey: goalie.trim().toUpperCase() === 'EN' ? 'EN' : (goalie || null), period: parseInt(periodV), gameTime: time || null, details: strength === 'EV' ? null : strength }
              : { jerseyNumber: jersey || null, penaltyMinutes: mins ? parseFloat(mins) : null, period: parseInt(periodV), gameTime: time || null, penaltyEndTime: endTime || null })}
            className="py-3 rounded-xl bg-[#003e79] text-white text-sm font-black active:bg-[#002d5a] disabled:opacity-40">
            {submitting ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
        <button onClick={onDelete} disabled={submitting}
          className="w-full py-2.5 rounded-xl bg-red-50 border border-red-200 text-red-600 text-sm font-bold active:bg-red-100">
          Delete this {isGoal ? 'goal' : 'penalty'}
        </button>
      </div>
    </div>
  );
}

// The announcer script - exactly what the scorekeeper reads over the PA
function AnnounceModal({ event, teamName, players, onClose }: {
  event: any; teamName: string; players: RosterPlayer[]; onClose: () => void;
}) {
  const nameOf = (jersey: string | null) => {
    if (!jersey) return '';
    const p = players.find(pl => pl.jersey_number === jersey);
    return p ? ` ${`${p.first_name} ${p.last_name}`.toUpperCase()}` : '';
  };
  const isGoal = event.event_type === 'goal';
  const lines: string[] = [];
  if (isGoal) {
    lines.push(`Scored by #${event.jersey_number || '?'}${nameOf(event.jersey_number)},`);
    const assists = [event.assist1_jersey, event.assist2_jersey].filter(Boolean)
      .map((j: string) => `#${j}${nameOf(j)}`);
    lines.push(assists.length ? `Assisted by ${assists.join(' and ')},` : 'Unassisted,');
    if (event.game_time) lines.push(`Time of the goal, ${event.game_time}.`);
  } else {
    lines.push(event.jersey_number === 'COACH' ? 'Bench penalty to the coach,' : `To #${event.jersey_number || '?'}${nameOf(event.jersey_number)},`);
    lines.push(`${event.penalty_minutes || 2} minutes for ${event.penalty_type || 'a penalty'},`);
    if (event.game_time) lines.push(`Time of the penalty, ${event.game_time}.`);
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-6" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl p-6" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 mb-4">
          <svg className="w-5 h-5 text-[#003e79]" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M10.34 15.84c-.688-.06-1.386-.09-2.09-.09H7.5a4.5 4.5 0 110-9h.75c.704 0 1.402-.03 2.09-.09m0 9.18c.253.962.584 1.892.985 2.783.247.55.06 1.21-.463 1.511l-.657.38c-.551.318-1.26.117-1.527-.461a20.845 20.845 0 01-1.44-4.282m3.102.069a18.03 18.03 0 01-.59-4.59c0-1.586.205-3.124.59-4.59m0 9.18a23.848 23.848 0 018.835 2.535M10.34 6.66a23.847 23.847 0 008.835-2.535m0 0A23.74 23.74 0 0018.795 3m.38 1.125a23.91 23.91 0 011.014 5.395m-1.014 8.855c-.118.38-.245.754-.38 1.125m.38-1.125a23.91 23.91 0 001.014-5.395m0-3.46c.495.413.811 1.035.811 1.73 0 .695-.316 1.317-.811 1.73" /></svg>
          <h3 className="text-lg font-extrabold text-[#1d1d1f]">{teamName} {isGoal ? 'goal' : 'penalty'}:</h3>
        </div>
        <div className="space-y-2.5">
          {lines.map((l, i) => (
            <p key={i} className="text-lg text-[#1d1d1f] leading-snug flex gap-2.5">
              <span className="text-[#86868b]">•</span>
              <span>{l}</span>
            </p>
          ))}
        </div>
        <button onClick={onClose}
          className="mt-6 w-full py-3 rounded-xl bg-[#003e79] text-white text-sm font-bold active:bg-[#002d5a]">
          Done
        </button>
      </div>
    </div>
  );
}
