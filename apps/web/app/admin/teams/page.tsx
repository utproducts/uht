'use client';

import { useState, useEffect, useCallback } from 'react';

const API = process.env.NEXT_PUBLIC_API_URL || 'https://uht.chad-157.workers.dev';

interface Player {
  id: string;
  first_name: string;
  last_name: string;
  date_of_birth: string | null;
  usa_hockey_number: string | null;
  jersey_number: string | null;
  position: string | null;
  shoots: string | null;
  roster_status: string;
  guardians: Guardian[];
}

interface Guardian {
  player_id: string;
  relationship: string;
  user_id: string;
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
}

interface Team {
  id: string;
  name: string;
  age_group: string;
  division_level: string | null;
  organization_id: string | null;
  organization_name: string | null;
  city: string | null;
  state: string | null;
  season: string | null;
  head_coach_name: string | null;
  head_coach_email: string | null;
  head_coach_phone: string | null;
  manager_name: string | null;
  manager_email: string | null;
  manager_phone: string | null;
  player_count: number;
  created_at: string;
  created_by: string | null;
  invite_code: string | null;
}

interface OrgGroup {
  org_id: string | null;
  org_name: string;
  teams: Team[];
}

const US_STATES = ['AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY'];


// Events this team is registered for (both registration tables).
function TeamEventsPanel({ teamId }: { teamId: string }) {
  const [events, setEvents] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setEvents([]);
    fetch(`${API}/api/teams/admin/${teamId}/events`, {
      headers: {
        'X-Dev-Bypass': 'true',
        ...(typeof window !== 'undefined' && localStorage.getItem('uht_token') ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` } : {}),
      },
    }).then(r => r.json()).then(j => {
      if (!cancelled) { if (j.success) setEvents(j.data || []); setLoading(false); }
    }).catch(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [teamId]);

  const statusStyle = (s: string) => {
    const v = String(s || '').toLowerCase();
    if (v === 'approved' || v === 'paid') return 'bg-emerald-50 border-emerald-200 text-emerald-700';
    if (v === 'pending' || v === 'awaiting_payment' || v === 'submitted') return 'bg-amber-50 border-amber-200 text-amber-700';
    if (v === 'denied' || v === 'rejected' || v === 'withdrawn') return 'bg-red-50 border-red-200 text-red-600';
    return 'bg-[#fafafa] border-[#e8e8ed] text-[#6e6e73]';
  };

  return (
    <div className="px-6 py-4 border-b border-[#e8e8ed]">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-[#86868b] mb-3">
        Event Registrations {!loading && `(${events.length})`}
      </h4>
      {loading ? (
        <div className="flex items-center gap-2 text-sm text-[#86868b]">
          <div className="animate-spin h-4 w-4 border-2 border-[#003e79] border-t-transparent rounded-full" />
          Loading events...
        </div>
      ) : events.length === 0 ? (
        <p className="text-sm text-[#86868b]">This team is not registered for any events</p>
      ) : (
        <div className="space-y-2">
          {events.map(ev => (
            <div key={ev.event_id} className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-white rounded-lg border border-[#e8e8ed] px-3 py-2">
              <span className="text-sm font-semibold text-[#1d1d1f]">{ev.event_name}</span>
              <span className="text-xs text-[#86868b]">
                {ev.start_date}{ev.end_date && ev.end_date !== ev.start_date ? ` to ${ev.end_date}` : ''}
                {ev.city ? ` · ${ev.city}${ev.state ? `, ${ev.state}` : ''}` : ''}
              </span>
              {(ev.age_group || ev.division_level) && (
                <span className="text-xs text-[#6e6e73]">{[ev.age_group, ev.division_level].filter(Boolean).join(' ')}</span>
              )}
              <span className={`ml-auto inline-flex rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${statusStyle(ev.status)}`}>
                {String(ev.status || '').replace(/_/g, ' ') || 'unknown'}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// App access: who can run this team in the app (team_coaches/team_managers).
// Fixes the "listed as manager but can't edit the roster" calls without a
// database query - add by account email, remove with one click.
function TeamStaffPanel({ teamId }: { teamId: string }) {
  const [staff, setStaff] = useState<any[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'coach' | 'manager'>('manager');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const hdrs = (): Record<string, string> => ({
    'X-Dev-Bypass': 'true', 'Content-Type': 'application/json',
    ...(typeof window !== 'undefined' && localStorage.getItem('uht_token') ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` } : {}),
  });
  const load = async () => {
    try {
      const res = await fetch(`${API}/api/teams/admin/${teamId}/staff`, { headers: hdrs() });
      const j = await res.json();
      if (j.success) setStaff(j.data || []);
    } catch {}
  };
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [teamId]);

  const add = async () => {
    if (!email.trim()) return;
    setBusy(true); setMsg('');
    try {
      const res = await fetch(`${API}/api/teams/admin/${teamId}/staff`, {
        method: 'POST', headers: hdrs(), body: JSON.stringify({ email: email.trim(), role }),
      });
      const j = await res.json();
      if (j.success) { setEmail(''); setMsg('Added. They may need to force-close and reopen the app.'); await load(); }
      else setMsg(j.error || 'Could not add');
    } catch { setMsg('Could not add - check your connection'); }
    setBusy(false);
  };

  const remove = async (row: any) => {
    if (!window.confirm(`Remove ${row.email} as ${row.staff_role} of this team?`)) return;
    try {
      await fetch(`${API}/api/teams/admin/${teamId}/staff/${row.user_id}?role=${row.staff_role}`, { method: 'DELETE', headers: hdrs() });
      await load();
    } catch {}
  };

  return (
    <div className="px-6 py-4 border-b border-[#e8e8ed]">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-[#86868b] mb-1">App Access (Coaches &amp; Managers)</h4>
      <p className="text-xs text-[#86868b] mb-3">These accounts can edit this team's roster, check in, and see scoresheets in the app and on the site.</p>
      <div className="flex flex-wrap gap-2 mb-3">
        {staff.map(r => (
          <span key={`${r.user_id}-${r.staff_role}`} className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold ${r.staff_role === 'manager' ? 'bg-purple-50 border-purple-200 text-purple-800' : 'bg-blue-50 border-blue-200 text-blue-800'}`}>
            {[r.first_name, r.last_name].filter(Boolean).join(' ') || r.email}
            <span className="opacity-60">{r.email}</span>
            <span className="uppercase text-[9px] tracking-wider opacity-70">{r.staff_role}</span>
            <button onClick={() => remove(r)} className="text-[#86868b] hover:text-red-600 font-bold">&times;</button>
          </span>
        ))}
        {staff.length === 0 && <span className="text-sm text-[#86868b]">No app accounts attached - add one below.</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input value={email} onChange={e => setEmail(e.target.value)} onKeyDown={e => e.key === 'Enter' && add()}
          placeholder="account email" type="email"
          className="px-3 py-2 rounded-lg border border-[#e8e8ed] text-sm outline-none focus:border-[#003e79] w-60" />
        <select value={role} onChange={e => setRole(e.target.value as any)}
          className="px-2 py-2 rounded-lg border border-[#e8e8ed] text-sm bg-white">
          <option value="manager">Manager</option>
          <option value="coach">Coach</option>
        </select>
        <button onClick={add} disabled={busy || !email.trim()}
          className="px-4 py-2 rounded-lg bg-[#003e79] text-white text-xs font-bold disabled:opacity-50">
          {busy ? 'Adding…' : 'Add'}
        </button>
        {msg && <span className="text-xs text-[#6e6e73]">{msg}</span>}
      </div>
    </div>
  );
}

export default function TeamsPage() {
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  // Roster deep link (/admin/teams?roster=<id>): fetch THAT team by id so it
  // always appears, even when new_only or a name mismatch would hide it.
  const [pinnedTeamId, setPinnedTeamId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('roster');
  });
  const [stateFilter, setStateFilter] = useState('');
  const [seasonFilter, setSeasonFilter] = useState('');
  const [viewMode, setViewMode] = useState<'org' | 'list'>('org');
  const [expandedOrgs, setExpandedOrgs] = useState<Set<string>>(new Set());
  const [total, setTotal] = useState(0);

  // Roster expand state
  const [expandedTeamId, setExpandedTeamId] = useState<string | null>(null);
  const [roster, setRoster] = useState<Player[]>([]);
  const [rosterLoading, setRosterLoading] = useState(false);

  // Delete modal state
  // Move-team-to-organization state
  const [orgs, setOrgs] = useState<{ id: string; name: string; state: string | null }[]>([]);
  const [moveModal, setMoveModal] = useState<{ team: Team } | null>(null);
  const [moveOrgId, setMoveOrgId] = useState('');
  const [moveSearch, setMoveSearch] = useState('');
  const [moveSaving, setMoveSaving] = useState(false);
  const [moveError, setMoveError] = useState('');

  const [deleteModal, setDeleteModal] = useState<{ team: Team } | null>(null);
  // Rename + roster editing (Johnny's small fixes, 9/25)
  const [renameModal, setRenameModal] = useState<{ team: Team } | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameSaving, setRenameSaving] = useState(false);
  const [addingPlayer, setAddingPlayer] = useState(false);
  const [newPlayer, setNewPlayer] = useState({ first: '', last: '', jersey: '', position: '' });
  const [playerSaving, setPlayerSaving] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const fetchTeams = useCallback(async () => {
    setLoading(true);
    try {
      const authHeaders = {
        'X-Dev-Bypass': 'true',
        ...(typeof window !== 'undefined' && localStorage.getItem('uht_token')
          ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` }
          : {}),
      };
      const buildParams = (page: number) => {
        const p = new URLSearchParams({ new_only: 'true', per_page: '500', page: String(page) });
        if (pinnedTeamId) p.set('team_id', pinnedTeamId);
        else if (search) p.set('search', search);
        if (stateFilter) p.set('state', stateFilter);
        if (seasonFilter) p.set('season', seasonFilter);
        return p;
      };

      const res = await fetch(`${API}/api/teams/admin/list?${buildParams(1)}`, { headers: authHeaders });
      const data = await res.json();
      if (data.success) {
        let all = data.data || [];
        // The API caps per_page, so a large team count comes back paginated.
        // This page renders one scrollable list, so pull the rest — otherwise
        // teams past the cap silently disappear from the scroll while still
        // being findable by search.
        const totalPages = data.pagination?.totalPages || 1;
        if (totalPages > 1) {
          const rest = await Promise.all(
            Array.from({ length: totalPages - 1 }, (_, i) =>
              fetch(`${API}/api/teams/admin/list?${buildParams(i + 2)}`, { headers: authHeaders })
                .then(r => r.json())
                .then(j => (j.success ? j.data || [] : []))
                .catch(() => [])
            )
          );
          all = all.concat(...rest);
        }
        setTeams(all);
        setTotal(data.pagination?.total || all.length);
      }
    } catch (err) {
      console.error('Failed to load teams:', err);
    } finally {
      setLoading(false);
    }
  }, [search, stateFilter, seasonFilter, pinnedTeamId]);

  useEffect(() => {
    fetchTeams();
  }, [fetchTeams]);

  // Organizations for the move picker
  useEffect(() => {
    fetch(`${API}/api/organizations/admin/list`, {
      headers: { 'X-Dev-Bypass': 'true', ...(typeof window !== 'undefined' && localStorage.getItem('uht_token') ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` } : {}) },
    })
      .then(r => r.json())
      .then(j => { if (j.success) setOrgs(j.data || []); })
      .catch(() => {});
  }, []);

  const handleMoveOrg = async () => {
    if (!moveModal) return;
    setMoveSaving(true);
    setMoveError('');
    try {
      const res = await fetch(`${API}/api/teams/admin/${moveModal.team.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Dev-Bypass': 'true',
          ...(typeof window !== 'undefined' && localStorage.getItem('uht_token') ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` } : {}),
        },
        body: JSON.stringify({ organization_id: moveOrgId || null }),
      });
      const data = await res.json();
      if (data.success) {
        const org = orgs.find(o => o.id === moveOrgId);
        setTeams(prev => prev.map(t => t.id === moveModal.team.id
          ? { ...t, organization_id: moveOrgId || null, organization_name: org?.name || null }
          : t));
        setMoveModal(null);
        setMoveSearch('');
      } else {
        setMoveError(data.error || 'Failed to change organization');
      }
    } catch {
      setMoveError('Network error — please try again');
    } finally {
      setMoveSaving(false);
    }
  };

  // Deep link from event participants: /admin/teams?roster=<teamId>&q=<name>
  // opens with the team searched and its roster expanded
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const rosterTeam = params.get('roster');
    const q = params.get('q');
    if (q && !rosterTeam) setSearch(q);
    if (rosterTeam) toggleTeamExpand(rosterTeam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fetch roster when team is expanded
  const adminHdrs = (): Record<string, string> => ({
    'Content-Type': 'application/json',
    'X-Dev-Bypass': 'true',
    ...(typeof window !== 'undefined' && localStorage.getItem('uht_token')
      ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` }
      : {}),
  });

  const reloadRoster = async (teamId: string) => {
    try {
      const res = await fetch(`${API}/api/teams/admin/team-roster/${teamId}`, { headers: adminHdrs() });
      const data = await res.json();
      if (data.success) setRoster(data.data || []);
    } catch {}
  };

  const saveRename = async () => {
    if (!renameModal || renameValue.trim().length < 2) return;
    setRenameSaving(true);
    try {
      const res = await fetch(`${API}/api/teams/admin/${renameModal.team.id}`, {
        method: 'PATCH', headers: adminHdrs(), body: JSON.stringify({ name: renameValue.trim() }),
      });
      const j = await res.json();
      if (j.success) {
        setTeams(prev => prev.map(t => t.id === renameModal.team.id ? { ...t, name: renameValue.trim() } : t));
        setRenameModal(null);
      }
    } catch {}
    setRenameSaving(false);
  };

  const addPlayer = async () => {
    if (!expandedTeamId || !newPlayer.first.trim() || !newPlayer.last.trim()) return;
    setPlayerSaving(true);
    try {
      const res = await fetch(`${API}/api/teams/${expandedTeamId}/players/bulk`, {
        method: 'POST', headers: adminHdrs(),
        body: JSON.stringify({ players: [{ firstName: newPlayer.first.trim(), lastName: newPlayer.last.trim(), jerseyNumber: newPlayer.jersey.trim() || undefined, position: newPlayer.position || undefined }] }),
      });
      const j = await res.json();
      if (j.success) {
        setNewPlayer({ first: '', last: '', jersey: '', position: '' });
        setAddingPlayer(false);
        await reloadRoster(expandedTeamId);
        setTeams(prev => prev.map(t => t.id === expandedTeamId ? { ...t, player_count: (t.player_count || 0) + 1 } : t));
      }
    } catch {}
    setPlayerSaving(false);
  };

  const removePlayer = async (player: Player) => {
    if (!expandedTeamId) return;
    if (!confirm(`Remove ${player.first_name} ${player.last_name} from this roster?`)) return;
    try {
      const res = await fetch(`${API}/api/teams/${expandedTeamId}/players/${player.id}`, {
        method: 'DELETE', headers: adminHdrs(),
      });
      const j = await res.json();
      if (j.success) {
        setRoster(prev => prev.filter(pl => pl.id !== player.id));
        setTeams(prev => prev.map(t => t.id === expandedTeamId ? { ...t, player_count: Math.max(0, (t.player_count || 1) - 1) } : t));
      }
    } catch {}
  };

  const toggleTeamExpand = async (teamId: string) => {
    if (expandedTeamId === teamId) {
      setExpandedTeamId(null);
      setRoster([]);
      return;
    }
    setExpandedTeamId(teamId);
    setRosterLoading(true);
    setRoster([]);
    try {
      const res = await fetch(`${API}/api/teams/admin/team-roster/${teamId}`, {
        headers: { 'X-Dev-Bypass': 'true', ...(typeof window !== 'undefined' && localStorage.getItem('uht_token') ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` } : {}) },
      });
      const data = await res.json();
      if (data.success) {
        setRoster(data.data || []);
      }
    } catch (err) {
      console.error('Failed to load roster:', err);
    } finally {
      setRosterLoading(false);
    }
  };

  // Delete team
  const handleDelete = async () => {
    if (!deleteModal || deleteConfirm.toUpperCase() !== 'DELETE') return;
    setDeleting(true);
    setDeleteError('');
    try {
      const res = await fetch(`${API}/api/teams/admin/${deleteModal.team.id}`, {
        method: 'DELETE',
        headers: { 'X-Dev-Bypass': 'true', ...(typeof window !== 'undefined' && localStorage.getItem('uht_token') ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` } : {}) },
      });
      const data = await res.json();
      if (data.success) {
        setTeams(prev => prev.filter(t => t.id !== deleteModal.team.id));
        setTotal(prev => prev - 1);
        if (expandedTeamId === deleteModal.team.id) {
          setExpandedTeamId(null);
          setRoster([]);
        }
        setDeleteModal(null);
        setDeleteConfirm('');
      } else {
        setDeleteError(data.error || 'Failed to delete team');
      }
    } catch (err) {
      setDeleteError('Network error — please try again');
    } finally {
      setDeleting(false);
    }
  };

  // Group teams by organization
  const orgGroups: OrgGroup[] = (() => {
    const map = new Map<string, OrgGroup>();
    const unaffiliated: Team[] = [];

    for (const team of teams) {
      if (team.organization_id && team.organization_name) {
        const key = team.organization_id;
        if (!map.has(key)) {
          map.set(key, { org_id: team.organization_id, org_name: team.organization_name, teams: [] });
        }
        map.get(key)!.teams.push(team);
      } else {
        unaffiliated.push(team);
      }
    }

    const groups = Array.from(map.values()).sort((a, b) => a.org_name.localeCompare(b.org_name));
    if (unaffiliated.length > 0) {
      groups.push({ org_id: null, org_name: 'Unaffiliated', teams: unaffiliated });
    }
    return groups;
  })();

  // Get unique states from loaded teams for filter chips
  const activeStates = Array.from(new Set(teams.map(t => t.state).filter(Boolean))).sort() as string[];

  const toggleOrg = (key: string) => {
    setExpandedOrgs(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const expandAll = () => setExpandedOrgs(new Set(orgGroups.map(g => g.org_id || 'unaffiliated')));
  const collapseAll = () => setExpandedOrgs(new Set());

  // Shared team row renderer
  const renderTeamRow = (team: Team, showOrg: boolean) => {
    const isExpanded = expandedTeamId === team.id;
    return (
      <tbody key={team.id}>
        <tr
          onClick={() => toggleTeamExpand(team.id)}
          className={`border-t border-[#f0f0f0] cursor-pointer transition ${isExpanded ? 'bg-[#f0f7ff]' : 'hover:bg-[#fafafa]'}`}
        >
          <td className="px-5 py-3">
            <div className="flex items-center gap-2">
              <svg className={`w-3.5 h-3.5 text-[#86868b] transition-transform flex-shrink-0 ${isExpanded ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
              </svg>
              <span className="font-medium text-[#1d1d1f]">{team.name}</span>
            </div>
          </td>
          {showOrg && (
            <td className="px-5 py-3 text-[#6e6e73]">{team.organization_name || '—'}</td>
          )}
          <td className="px-5 py-3">
            <span className="px-2 py-0.5 bg-blue-50 text-blue-700 text-xs rounded-full">
              {team.age_group}
            </span>
          </td>
          <td className="px-5 py-3 text-[#6e6e73]">
            {[team.city, team.state].filter(Boolean).join(', ') || '—'}
          </td>
          <td className="px-5 py-3">
            {team.head_coach_name ? (
              <div>
                <span className="text-[#1d1d1f]">{team.head_coach_name}</span>
                {team.head_coach_email && (
                  <p className="text-[11px] text-[#86868b]">{team.head_coach_email}</p>
                )}
              </div>
            ) : (
              <span className="text-[#c7c7cc]">{'—'}</span>
            )}
          </td>
          <td className="px-5 py-3 text-center">
            <span className={`inline-flex items-center justify-center w-7 h-7 rounded-full text-xs font-medium ${team.player_count > 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-[#f5f5f7] text-[#86868b]'}`}>
              {team.player_count}
            </span>
          </td>
          <td className="px-5 py-3 text-[#6e6e73] text-xs">
            {team.season || <span className="text-[#c7c7cc]">{'—'}</span>}
          </td>
          <td className="px-5 py-3 text-right">
            <button
              onClick={(e) => { e.stopPropagation(); setRenameModal({ team }); setRenameValue(team.name); }}
              className="p-1.5 rounded-lg text-[#c7c7cc] hover:text-[#003e79] hover:bg-blue-50 transition mr-1"
              title="Rename team"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
              </svg>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); setMoveModal({ team }); setMoveOrgId(team.organization_id || ''); setMoveSearch(''); setMoveError(''); }}
              className="p-1.5 rounded-lg text-[#c7c7cc] hover:text-[#003e79] hover:bg-blue-50 transition mr-1"
              title="Change organization"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
              </svg>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); setDeleteModal({ team }); setDeleteConfirm(''); setDeleteError(''); }}
              className="p-1.5 rounded-lg text-[#c7c7cc] hover:text-red-500 hover:bg-red-50 transition"
              title="Delete team"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
            </button>
          </td>
        </tr>

        {/* Expanded roster panel */}
        {isExpanded && (
          <tr>
            <td colSpan={showOrg ? 8 : 7} className="p-0">
              <div className="bg-[#f8fafc] border-t border-b border-[#e0e7ef]">
                {/* Team contact header */}
                <div className="px-6 py-4 border-b border-[#e8e8ed]">
                  <h4 className="text-xs font-semibold uppercase tracking-wide text-[#86868b] mb-3">Team Contacts</h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {team.head_coach_name && (
                      <div className="flex items-start gap-3 bg-white rounded-lg border border-[#e8e8ed] p-3">
                        <div className="w-8 h-8 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center text-xs font-semibold flex-shrink-0">
                          HC
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-[#1d1d1f]">{team.head_coach_name}</p>
                          <p className="text-xs text-[#86868b]">Head Coach</p>
                          {team.head_coach_email && <p className="text-xs text-[#003e79] mt-0.5">{team.head_coach_email}</p>}
                          {team.head_coach_phone && <p className="text-xs text-[#6e6e73]">{team.head_coach_phone}</p>}
                        </div>
                      </div>
                    )}
                    {team.manager_name && (
                      <div className="flex items-start gap-3 bg-white rounded-lg border border-[#e8e8ed] p-3">
                        <div className="w-8 h-8 rounded-full bg-purple-100 text-purple-700 flex items-center justify-center text-xs font-semibold flex-shrink-0">
                          TM
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-[#1d1d1f]">{team.manager_name}</p>
                          <p className="text-xs text-[#86868b]">Team Manager</p>
                          {team.manager_email && <p className="text-xs text-[#003e79] mt-0.5">{team.manager_email}</p>}
                          {team.manager_phone && <p className="text-xs text-[#6e6e73]">{team.manager_phone}</p>}
                        </div>
                      </div>
                    )}
                    {!team.head_coach_name && !team.manager_name && (
                      <p className="text-sm text-[#86868b]">No team contacts on file</p>
                    )}
                  </div>
                </div>

                {/* Events this team is registered for */}
                <TeamEventsPanel teamId={team.id} />

                {/* Who can run this team in the app */}
                <TeamStaffPanel teamId={team.id} />

                {/* Player roster */}
                <div className="px-6 py-4">
                  <div className="flex items-center justify-between mb-3">
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-[#86868b]">
                      Player Roster {!rosterLoading && `(${roster.length})`}
                    </h4>
                    <button onClick={() => { setAddingPlayer(v => !v); setNewPlayer({ first: '', last: '', jersey: '', position: '' }); }}
                      className="text-xs font-bold text-[#003e79] hover:underline">
                      {addingPlayer ? 'Cancel' : '+ Add Player'}
                    </button>
                  </div>
                  {addingPlayer && (
                    <div className="flex flex-wrap items-center gap-2 mb-3 bg-[#f0f7ff] border border-[#bae6fd] rounded-xl p-3">
                      <input value={newPlayer.jersey} onChange={e => setNewPlayer({ ...newPlayer, jersey: e.target.value })} placeholder="#" inputMode="numeric"
                        className="w-14 px-2 py-2 rounded-lg border border-[#e0e0e5] text-sm text-center" />
                      <input value={newPlayer.first} onChange={e => setNewPlayer({ ...newPlayer, first: e.target.value })} placeholder="First name"
                        className="flex-1 min-w-[110px] px-3 py-2 rounded-lg border border-[#e0e0e5] text-sm" />
                      <input value={newPlayer.last} onChange={e => setNewPlayer({ ...newPlayer, last: e.target.value })} placeholder="Last name"
                        className="flex-1 min-w-[110px] px-3 py-2 rounded-lg border border-[#e0e0e5] text-sm" />
                      <select value={newPlayer.position} onChange={e => setNewPlayer({ ...newPlayer, position: e.target.value })}
                        className="px-2 py-2 rounded-lg border border-[#e0e0e5] text-sm bg-white">
                        <option value="">Position</option>
                        <option value="forward">Forward</option>
                        <option value="defense">Defense</option>
                        <option value="goalie">Goalie</option>
                      </select>
                      <button onClick={addPlayer} disabled={playerSaving || !newPlayer.first.trim() || !newPlayer.last.trim()}
                        className="px-4 py-2 rounded-lg bg-[#003e79] text-white text-xs font-bold disabled:opacity-40">
                        {playerSaving ? 'Adding…' : 'Add'}
                      </button>
                    </div>
                  )}

                  {rosterLoading ? (
                    <div className="flex items-center gap-2 py-4 text-sm text-[#86868b]">
                      <div className="animate-spin h-4 w-4 border-2 border-[#003e79] border-t-transparent rounded-full" />
                      Loading roster...
                    </div>
                  ) : roster.length === 0 ? (
                    <p className="text-sm text-[#86868b] py-2">No players on this roster yet</p>
                  ) : (
                    <div className="bg-white rounded-lg border border-[#e8e8ed] overflow-hidden">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="bg-[#fafafa] text-left text-[10px] uppercase tracking-wide text-[#86868b]">
                            <th className="px-4 py-2 font-medium w-10">#</th>
                            <th className="px-4 py-2 font-medium">Player</th>
                            <th className="px-4 py-2 font-medium">Position</th>
                            <th className="px-4 py-2 font-medium">Shoots</th>
                            <th className="px-4 py-2 font-medium">DOB</th>
                            <th className="px-4 py-2 font-medium">Parent / Guardian</th>
                            <th className="px-4 py-2 font-medium">Contact</th>
                            <th className="px-4 py-2 font-medium w-10"></th>
                          </tr>
                        </thead>
                        <tbody>
                          {roster.map((player) => (
                            <tr key={player.id} className="border-t border-[#f0f0f0]">
                              <td className="px-4 py-2.5 text-[#6e6e73] font-mono text-xs">
                                {player.jersey_number || '—'}
                              </td>
                              <td className="px-4 py-2.5 font-medium text-[#1d1d1f]">
                                {player.first_name} {player.last_name}
                              </td>
                              <td className="px-4 py-2.5 text-[#6e6e73]">
                                {player.position || '—'}
                              </td>
                              <td className="px-4 py-2.5 text-[#6e6e73]">
                                {player.shoots || '—'}
                              </td>
                              <td className="px-4 py-2.5 text-[#6e6e73] text-xs">
                                {player.date_of_birth ? new Date(player.date_of_birth).toLocaleDateString() : '—'}
                              </td>
                              <td className="px-4 py-2.5">
                                {player.guardians.length > 0 ? (
                                  <div className="space-y-1">
                                    {player.guardians.map((g, gi) => (
                                      <div key={gi} className="text-xs">
                                        <span className="text-[#1d1d1f]">{g.first_name} {g.last_name}</span>
                                        <span className="text-[#c7c7cc] ml-1">({g.relationship})</span>
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="text-[#c7c7cc] text-xs">{'—'}</span>
                                )}
                              </td>
                              <td className="px-4 py-2.5">
                                {player.guardians.length > 0 ? (
                                  <div className="space-y-1">
                                    {player.guardians.map((g, gi) => (
                                      <div key={gi} className="text-xs">
                                        {g.email && <p className="text-[#003e79]">{g.email}</p>}
                                        {g.phone && <p className="text-[#6e6e73]">{g.phone}</p>}
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="text-[#c7c7cc] text-xs">{'—'}</span>
                                )}
                              </td>
                              <td className="px-4 py-2.5 text-right">
                                <button onClick={() => removePlayer(player)}
                                  className="p-1 rounded-lg text-[#c7c7cc] hover:text-red-500 hover:bg-red-50 transition" title="Remove from roster">
                                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                  </svg>
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            </td>
          </tr>
        )}
      </tbody>
    );
  };

  return (
    <div className="p-6 max-w-[1200px] mx-auto">
      {/* Header */}
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-[#1d1d1f]">Teams</h1>
        <p className="text-sm text-[#86868b] mt-1">
          Teams created through the new system, organized by organization
        </p>
      </div>

      {/* Stats row */}
      <div className="grid grid-cols-3 gap-4 mb-6">
        <div className="bg-white rounded-xl border border-[#e8e8ed] p-4">
          <p className="text-2xl font-semibold text-[#1d1d1f]">{total}</p>
          <p className="text-xs text-[#86868b] mt-0.5">Total Teams</p>
        </div>
        <div className="bg-white rounded-xl border border-[#e8e8ed] p-4">
          <p className="text-2xl font-semibold text-[#1d1d1f]">{orgGroups.filter(g => g.org_id).length}</p>
          <p className="text-xs text-[#86868b] mt-0.5">Organizations</p>
        </div>
        <div className="bg-white rounded-xl border border-[#e8e8ed] p-4">
          <p className="text-2xl font-semibold text-[#1d1d1f]">{activeStates.length}</p>
          <p className="text-xs text-[#86868b] mt-0.5">States</p>
        </div>
      </div>

      {/* Toolbar */}
      <div className="bg-white rounded-xl border border-[#e8e8ed] p-4 mb-4">
        <div className="flex flex-wrap items-center gap-3">
          {/* Search */}
          <div className="relative flex-1 min-w-[200px]">
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#86868b]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
            <input
              type="text"
              placeholder="Search teams, coaches, cities..."
              value={search}
              onChange={e => { setSearch(e.target.value); setPinnedTeamId(null); }}
              className="w-full pl-9 pr-3 py-2 rounded-lg border border-[#e8e8ed] text-sm focus:border-[#003e79] focus:ring-1 focus:ring-[#003e79]/20 outline-none"
            />
          </div>

          {/* State filter */}
          <select
            value={stateFilter}
            onChange={e => setStateFilter(e.target.value)}
            className="px-3 py-2 rounded-lg border border-[#e8e8ed] text-sm bg-white focus:border-[#003e79] outline-none"
          >
            <option value="">All States</option>
            {US_STATES.map(s => <option key={s} value={s}>{s}</option>)}
          </select>

          {/* Season filter */}
          <select
            value={seasonFilter}
            onChange={e => setSeasonFilter(e.target.value)}
            className="px-3 py-2 rounded-lg border border-[#e8e8ed] text-sm bg-white focus:border-[#003e79] outline-none"
          >
            <option value="">All Seasons</option>
            <option value="2026-2027">2026-2027</option>
            <option value="2027-2028">2027-2028</option>
            <option value="none">No Season Set</option>
          </select>

          {/* View toggle */}
          <div className="flex bg-[#f5f5f7] rounded-lg p-0.5">
            <button
              onClick={() => setViewMode('org')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition ${viewMode === 'org' ? 'bg-white shadow-sm text-[#1d1d1f]' : 'text-[#86868b]'}`}
            >
              By Org
            </button>
            <button
              onClick={() => setViewMode('list')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition ${viewMode === 'list' ? 'bg-white shadow-sm text-[#1d1d1f]' : 'text-[#86868b]'}`}
            >
              List
            </button>
          </div>
        </div>
      </div>

      {/* Content */}
      {loading ? (
        <div className="flex justify-center py-16">
          <div className="animate-spin h-8 w-8 border-3 border-[#003e79] border-t-transparent rounded-full" />
        </div>
      ) : teams.length === 0 ? (
        <div className="bg-white rounded-xl border border-[#e8e8ed] p-12 text-center">
          <div className="h-16 w-16 bg-[#f5f5f7] rounded-full flex items-center justify-center mx-auto mb-4">
            <svg className="w-8 h-8 text-[#86868b]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
          </div>
          <h3 className="text-lg font-medium text-[#1d1d1f]">No teams yet</h3>
          <p className="text-sm text-[#86868b] mt-1">
            Teams will appear here as coaches create them through the registration system
          </p>
        </div>
      ) : viewMode === 'org' ? (
        /* ORG VIEW */
        <div>
          <div className="flex justify-end gap-2 mb-3">
            <button onClick={expandAll} className="text-xs text-[#003e79] hover:underline">Expand All</button>
            <span className="text-[#e8e8ed]">|</span>
            <button onClick={collapseAll} className="text-xs text-[#003e79] hover:underline">Collapse All</button>
          </div>
          <div className="space-y-3">
            {orgGroups.map(group => {
              const key = group.org_id || 'unaffiliated';
              const isExpanded = expandedOrgs.has(key);
              return (
                <div key={key} className="bg-white rounded-xl border border-[#e8e8ed] overflow-hidden">
                  {/* Org header */}
                  <button
                    onClick={() => toggleOrg(key)}
                    className="w-full flex items-center justify-between px-5 py-4 hover:bg-[#fafafa] transition"
                  >
                    <div className="flex items-center gap-3">
                      <svg className={`w-4 h-4 text-[#86868b] transition-transform ${isExpanded ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                      </svg>
                      <div className="text-left">
                        <span className="font-semibold text-[#1d1d1f]">{group.org_name}</span>
                        {group.teams[0]?.state && (
                          <span className="ml-2 px-2 py-0.5 bg-[#f0f7ff] text-[#003e79] text-[11px] font-medium rounded-full">
                            {group.teams[0].state}
                          </span>
                        )}
                      </div>
                    </div>
                    <span className="text-sm text-[#86868b]">
                      {group.teams.length} team{group.teams.length !== 1 ? 's' : ''}
                    </span>
                  </button>

                  {/* Expanded team list */}
                  {isExpanded && (
                    <div className="border-t border-[#e8e8ed]">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="bg-[#fafafa] text-left text-[11px] uppercase tracking-wide text-[#86868b]">
                            <th className="px-5 py-2 font-medium">Team Name</th>
                            <th className="px-5 py-2 font-medium">Age Group</th>
                            <th className="px-5 py-2 font-medium">Location</th>
                            <th className="px-5 py-2 font-medium">Head Coach</th>
                            <th className="px-5 py-2 font-medium">Players</th>
                            <th className="px-5 py-2 font-medium">Season</th>
                            <th className="px-5 py-2 font-medium w-10"></th>
                          </tr>
                        </thead>
                        {group.teams.map(team => renderTeamRow(team, false))}
                      </table>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        /* LIST VIEW */
        <div className="bg-white rounded-xl border border-[#e8e8ed] overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-[#fafafa] text-left text-[11px] uppercase tracking-wide text-[#86868b] border-b border-[#e8e8ed]">
                <th className="px-5 py-3 font-medium">Team</th>
                <th className="px-5 py-3 font-medium">Organization</th>
                <th className="px-5 py-3 font-medium">Age Group</th>
                <th className="px-5 py-3 font-medium">Location</th>
                <th className="px-5 py-3 font-medium">Coach</th>
                <th className="px-5 py-3 font-medium">Players</th>
                <th className="px-5 py-3 font-medium">Season</th>
                <th className="px-5 py-3 font-medium w-10"></th>
              </tr>
            </thead>
            {teams.map(team => renderTeamRow(team, true))}
          </table>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {/* Change organization */}
      {moveModal && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4" onClick={() => !moveSaving && setMoveModal(null)}>
          <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-lg max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-[#f0f0f0]">
              <h3 className="text-lg font-semibold text-[#1d1d1f]">Change Organization</h3>
              <p className="text-sm text-[#6e6e73] mt-0.5">{moveModal.team.name}</p>
              <p className="text-xs text-[#86868b] mt-1">
                Currently: <span className="font-medium text-[#1d1d1f]">{moveModal.team.organization_name || 'Unaffiliated'}</span>
              </p>
            </div>

            <div className="px-5 py-3 border-b border-[#f0f0f0]">
              <input
                value={moveSearch}
                onChange={e => setMoveSearch(e.target.value)}
                placeholder="Search organizations..."
                className="w-full px-3 py-2.5 rounded-xl border border-[#e0e0e5] text-sm focus:outline-none focus:border-[#003e79]"
              />
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-2">
              <button
                onClick={() => setMoveOrgId('')}
                className={`w-full text-left px-3 py-2.5 rounded-xl mb-1 transition ${moveOrgId === '' ? 'bg-[#f0f7ff] border border-[#003e79]' : 'hover:bg-[#fafafa] border border-transparent'}`}
              >
                <span className="text-sm font-medium text-[#1d1d1f]">Unaffiliated</span>
                <span className="block text-xs text-[#86868b]">Remove from any organization</span>
              </button>
              {(() => {
                const matches = orgs.filter(o => !moveSearch || o.name.toLowerCase().includes(moveSearch.toLowerCase()));
                // ~1,500 organizations exist — rendering them all locks up the
                // modal, so show a slice until they type.
                const shown = matches.slice(0, 60);
                return (
                  <>
                    {matches.length > shown.length && (
                      <p className="text-xs text-[#86868b] px-3 py-2">
                        Showing {shown.length} of {matches.length} — type to narrow the list.
                      </p>
                    )}
                    {shown.map(o => (
                      <button
                        key={o.id}
                        onClick={() => setMoveOrgId(o.id)}
                        className={`w-full text-left px-3 py-2.5 rounded-xl mb-1 transition ${moveOrgId === o.id ? 'bg-[#f0f7ff] border border-[#003e79]' : 'hover:bg-[#fafafa] border border-transparent'}`}
                      >
                        <span className="text-sm font-medium text-[#1d1d1f]">{o.name}</span>
                        {o.state && <span className="block text-xs text-[#86868b]">{o.state}</span>}
                      </button>
                    ))}
                    {matches.length === 0 && (
                      <p className="text-sm text-[#86868b] py-4 text-center">No organizations match that search.</p>
                    )}
                  </>
                );
              })()}
            </div>

            {moveError && (
              <p className="px-5 text-sm text-red-600">{moveError}</p>
            )}

            <div className="px-5 py-4 border-t border-[#f0f0f0] flex gap-2">
              <button
                onClick={() => setMoveModal(null)}
                disabled={moveSaving}
                className="flex-1 py-2.5 rounded-xl border border-[#e0e0e5] text-sm font-semibold text-[#6e6e73] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleMoveOrg}
                disabled={moveSaving || moveOrgId === (moveModal.team.organization_id || '')}
                className="flex-1 py-2.5 rounded-xl bg-[#003e79] text-white text-sm font-semibold disabled:opacity-40"
              >
                {moveSaving ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {renameModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={() => setRenameModal(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[#1d1d1f]">Rename Team</h2>
            <input value={renameValue} onChange={e => setRenameValue(e.target.value)} autoFocus
              className="w-full px-4 py-2.5 rounded-xl border border-[#e0e0e5] text-sm focus:border-[#003e79] outline-none" />
            <p className="text-xs text-[#86868b]">The new name shows everywhere: schedules, scoresheets, standings, and the app.</p>
            <div className="flex justify-end gap-3">
              <button onClick={() => setRenameModal(null)} className="px-5 py-2.5 bg-[#f5f5f7] text-[#3d3d3d] font-semibold rounded-full text-sm">Cancel</button>
              <button onClick={saveRename} disabled={renameSaving || renameValue.trim().length < 2}
                className="px-5 py-2.5 bg-[#003e79] text-white font-semibold rounded-full text-sm disabled:opacity-50">
                {renameSaving ? 'Saving...' : 'Save Name'}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={() => setDeleteModal(null)}>
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md mx-4 overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-full bg-red-100 flex items-center justify-center">
                  <svg className="w-5 h-5 text-red-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                  </svg>
                </div>
                <div>
                  <h3 className="text-lg font-semibold text-[#1d1d1f]">Delete Team</h3>
                  <p className="text-sm text-[#86868b]">This action cannot be undone</p>
                </div>
              </div>

              <div className="bg-[#fafafa] rounded-lg p-4 mb-4">
                <p className="text-sm text-[#1d1d1f]">
                  <span className="font-semibold">{deleteModal.team.name}</span>
                  {deleteModal.team.organization_name && (
                    <span className="text-[#86868b]"> ({deleteModal.team.organization_name})</span>
                  )}
                </p>
                {deleteModal.team.player_count > 0 && (
                  <p className="text-xs text-amber-600 mt-1">
                    This team has {deleteModal.team.player_count} player{deleteModal.team.player_count !== 1 ? 's' : ''} on the roster
                  </p>
                )}
              </div>

              {deleteError && (
                <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 mb-4">
                  <p className="text-sm text-red-700">{deleteError}</p>
                </div>
              )}

              <div className="mb-4">
                <label className="block text-sm text-[#6e6e73] mb-1.5">
                  Type <span className="font-semibold text-[#1d1d1f]">delete</span> to confirm
                </label>
                <input
                  type="text"
                  value={deleteConfirm}
                  onChange={e => setDeleteConfirm(e.target.value)}
                  placeholder="delete"
                  autoFocus
                  className="w-full px-3 py-2 rounded-lg border border-[#e8e8ed] text-sm focus:border-red-400 focus:ring-1 focus:ring-red-200 outline-none"
                  onKeyDown={e => { if (e.key === 'Enter' && deleteConfirm.toUpperCase() === 'DELETE') handleDelete(); }}
                />
              </div>
            </div>

            <div className="flex gap-3 px-6 py-4 bg-[#fafafa] border-t border-[#e8e8ed]">
              <button
                onClick={() => setDeleteModal(null)}
                className="flex-1 px-4 py-2.5 rounded-lg border border-[#e8e8ed] text-sm font-medium text-[#1d1d1f] hover:bg-white transition"
              >
                Cancel
              </button>
              <button
                onClick={handleDelete}
                disabled={deleteConfirm.toUpperCase() !== 'DELETE' || deleting}
                className="flex-1 px-4 py-2.5 rounded-lg bg-red-600 text-white text-sm font-medium hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed transition"
              >
                {deleting ? 'Deleting...' : 'Delete Team'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
