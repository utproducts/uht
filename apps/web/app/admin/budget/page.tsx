'use client';

import { useState, useEffect, useCallback } from 'react';

const API = (process.env.NEXT_PUBLIC_API_URL || 'https://uht.chad-157.workers.dev') + '/api/financials';

function hdrs(extra?: Record<string, string>): Record<string, string> {
  return {
    ...(typeof window !== 'undefined' && localStorage.getItem('uht_token') ? { Authorization: `Bearer ${localStorage.getItem('uht_token')}` } : {}),
    ...extra,
  };
}

const fmt = (cents: number) => {
  const sign = cents < 0 ? '-' : '';
  return sign + '$' + Math.round(Math.abs(cents) / 100).toLocaleString('en-US');
};
const fmtDate = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

// Dollars <-> cents for inputs. Keep raw strings in state so typing isn't fought.
const centsToInput = (c: number | null | undefined) => (c === null || c === undefined) ? '' : String(Math.round(c) / 100);
const inputToCents = (s: string): number | null => {
  const t = s.replace(/[$,\s]/g, '');
  if (t === '' || isNaN(Number(t))) return null;
  return Math.round(Number(t) * 100);
};

const CATEGORY_OPTIONS: { value: string; label: string; type: 'revenue' | 'expense' }[] = [
  { value: 'registration_revenue', label: 'Registration revenue', type: 'revenue' },
  { value: 'hotel_rebates', label: 'Hotel rebates', type: 'revenue' },
  { value: 'rink_rental', label: 'Rink Rental', type: 'expense' },
  { value: 'referees', label: 'Referees', type: 'expense' },
  { value: 'trophies', label: 'Trophies/Awards', type: 'expense' },
  { value: 'hotel_costs', label: 'Hotel Costs', type: 'expense' },
  { value: 'marketing', label: 'Marketing', type: 'expense' },
  { value: 'travel', label: 'Travel', type: 'expense' },
  { value: 'supplies', label: 'Supplies', type: 'expense' },
  { value: 'insurance', label: 'Insurance', type: 'expense' },
  { value: 'staff', label: 'Staff', type: 'expense' },
  { value: 'other', label: 'Other', type: 'expense' },
];

/* ─── Editable grid row (budget + forecast as qty x rate or flat amount) ─── */
type Row = {
  key: string;
  item_type: 'revenue' | 'expense';
  label: string;
  category: string | null;
  budget_qty: string; budget_rate: string; budget_amount: string;
  forecast_qty: string; forecast_rate: string; forecast_amount: string;
  notes: string;
};

let rowKeySeq = 1;
const newKey = () => `row-${rowKeySeq++}`;

function rowBudgetCents(r: Row): number {
  const q = r.budget_qty === '' ? null : Number(r.budget_qty);
  const rate = inputToCents(r.budget_rate);
  if (q !== null && !isNaN(q) && rate !== null) return Math.round(q * rate);
  return inputToCents(r.budget_amount) ?? 0;
}
function rowForecastCents(r: Row): number | null {
  const q = r.forecast_qty === '' ? null : Number(r.forecast_qty);
  const rate = inputToCents(r.forecast_rate);
  if (q !== null && !isNaN(q) && rate !== null) return Math.round(q * rate);
  return inputToCents(r.forecast_amount);
}
// What the forecast counts as in totals (falls back to budget when blank)
const rowForecastEffective = (r: Row) => rowForecastCents(r) ?? rowBudgetCents(r);

/* ═══════════════ PER-EVENT EDITOR ═══════════════ */
function EventBudgetEditor({ eventId, onBack }: { eventId: string; onBack: () => void }) {
  const [event, setEvent] = useState<any>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [actuals, setActuals] = useState<Record<string, number>>({});
  const [teamSplit, setTeamSplit] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const j = await fetch(`${API}/budget/${eventId}`, { headers: hdrs() }).then(r => r.json());
      if (!j.success) { setError(j.error || 'Failed to load'); setLoading(false); return; }
      setEvent(j.data.event);
      setActuals(j.data.actuals || {});
      setTeamSplit(j.data.teamSplit || null);
      setRows((j.data.items || []).map((i: any): Row => ({
        key: newKey(),
        item_type: i.item_type,
        label: i.label,
        category: i.category || null,
        budget_qty: i.budget_qty === null || i.budget_qty === undefined ? '' : String(i.budget_qty),
        budget_rate: centsToInput(i.budget_rate_cents),
        budget_amount: centsToInput(i.budget_cents),
        forecast_qty: i.forecast_qty === null || i.forecast_qty === undefined ? '' : String(i.forecast_qty),
        forecast_rate: centsToInput(i.forecast_rate_cents),
        forecast_amount: centsToInput(i.forecast_cents),
        notes: i.notes || '',
      })));
    } catch (e: any) { setError('Network error'); }
    setLoading(false);
  }, [eventId]);
  useEffect(() => { load(); }, [load]);

  const update = (key: string, patch: Partial<Row>) =>
    setRows(rs => rs.map(r => r.key === key ? { ...r, ...patch } : r));
  const remove = (key: string) => setRows(rs => rs.filter(r => r.key !== key));
  const addRow = (type: 'revenue' | 'expense') =>
    setRows(rs => [...rs, {
      key: newKey(), item_type: type, label: '', category: null,
      budget_qty: '', budget_rate: '', budget_amount: '',
      forecast_qty: '', forecast_rate: '', forecast_amount: '', notes: '',
    }]);

  const save = async () => {
    setSaving(true); setError(null);
    const items = rows
      .filter(r => r.label.trim() !== '')
      .map(r => ({
        item_type: r.item_type,
        label: r.label.trim(),
        category: r.category,
        budget_qty: r.budget_qty === '' ? null : Number(r.budget_qty),
        budget_rate_cents: inputToCents(r.budget_rate),
        budget_cents: rowBudgetCents(r),
        forecast_qty: r.forecast_qty === '' ? null : Number(r.forecast_qty),
        forecast_rate_cents: inputToCents(r.forecast_rate),
        forecast_cents: rowForecastCents(r),
        notes: r.notes.trim() || null,
      }));
    try {
      const j = await fetch(`${API}/budget/${eventId}`, {
        method: 'PUT', headers: hdrs({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ items }),
      }).then(r => r.json());
      if (j.success) setSavedAt(new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }));
      else setError(j.error || 'Save failed');
    } catch (e) { setError('Network error - not saved'); }
    setSaving(false);
  };

  if (loading) return <div className="p-8 text-[#86868b]">Loading budget...</div>;
  if (!event) return <div className="p-8 text-red-600">{error || 'Event not found'}</div>;

  const revRows = rows.filter(r => r.item_type === 'revenue');
  const expRows = rows.filter(r => r.item_type === 'expense');
  const sum = (rs: Row[], f: (r: Row) => number) => rs.reduce((a, r) => a + f(r), 0);
  const totals = {
    budget: { rev: sum(revRows, rowBudgetCents), exp: sum(expRows, rowBudgetCents) },
    forecast: { rev: sum(revRows, rowForecastEffective), exp: sum(expRows, rowForecastEffective) },
  };
  const actualRev = (actuals.registration_revenue || 0) + (actuals.hotel_rebates || 0);
  const actualExp = CATEGORY_OPTIONS.filter(c => c.type === 'expense').reduce((a, c) => a + (actuals[c.value] || 0), 0);

  // Show the actual next to the FIRST row of each category so shared categories
  // (travel + local teams both = registration revenue) aren't double-counted
  const firstRowOfCategory: Record<string, string> = {};
  for (const r of rows) if (r.category && !(r.category in firstRowOfCategory)) firstRowOfCategory[r.category] = r.key;

  const numCell = 'w-16 px-1.5 py-1 border border-[#e5e5ea] rounded-md text-right text-sm focus:outline-none focus:border-[#005599]';
  const amtCell = 'w-24 px-1.5 py-1 border border-[#e5e5ea] rounded-md text-right text-sm focus:outline-none focus:border-[#005599]';

  const section = (title: string, sectionRows: Row[], type: 'revenue' | 'expense') => (
    <div className="bg-white rounded-xl border border-[#e5e5ea] overflow-hidden">
      <div className="px-4 py-2.5 bg-[#f5f5f7] border-b border-[#e5e5ea] flex items-center justify-between">
        <h3 className="text-sm font-semibold text-[#1d1d1f] uppercase tracking-wide">{title}</h3>
        <button onClick={() => addRow(type)} className="text-xs font-medium text-[#005599] hover:text-[#003e79]">+ Add line</button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[10px] uppercase tracking-wider text-[#86868b]">
              <th className="text-left px-4 py-2 min-w-[160px]">Line item</th>
              <th className="text-center px-1 py-2 bg-[#f0f6ff]" colSpan={3}>Budget (qty x rate or flat)</th>
              <th className="text-center px-1 py-2 bg-[#fffbeb]" colSpan={3}>Forecast (blank = budget)</th>
              <th className="text-right px-3 py-2">Actual</th>
              <th className="px-2 py-2"></th>
            </tr>
          </thead>
          <tbody>
            {sectionRows.map(r => {
              const bqr = r.budget_qty !== '' && inputToCents(r.budget_rate) !== null;
              const fqr = r.forecast_qty !== '' && inputToCents(r.forecast_rate) !== null;
              const showActual = r.category && firstRowOfCategory[r.category] === r.key;
              const catRowCount = r.category ? rows.filter(x => x.category === r.category).length : 0;
              return (
                <tr key={r.key} className="border-t border-[#f0f0f3]">
                  <td className="px-4 py-1.5">
                    <input value={r.label} onChange={e => update(r.key, { label: e.target.value })}
                      placeholder="Line item name"
                      className="w-full px-1.5 py-1 border border-transparent hover:border-[#e5e5ea] focus:border-[#005599] rounded-md text-sm focus:outline-none" />
                    <select value={r.category || ''} onChange={e => update(r.key, { category: e.target.value || null })}
                      className="mt-0.5 w-full text-[10px] text-[#86868b] bg-transparent focus:outline-none">
                      <option value="">no actuals link</option>
                      {CATEGORY_OPTIONS.filter(c => c.type === r.item_type).map(c =>
                        <option key={c.value} value={c.value}>actual: {c.label}</option>)}
                    </select>
                  </td>
                  <td className="px-1 py-1.5 bg-[#f0f6ff]/40">
                    <input value={r.budget_qty} onChange={e => update(r.key, { budget_qty: e.target.value })} placeholder="qty" className={numCell} />
                  </td>
                  <td className="px-1 py-1.5 bg-[#f0f6ff]/40">
                    <input value={r.budget_rate} onChange={e => update(r.key, { budget_rate: e.target.value })} placeholder="rate $" className={numCell} />
                  </td>
                  <td className="px-1 py-1.5 bg-[#f0f6ff]/40">
                    {bqr
                      ? <div className="w-24 px-1.5 py-1 text-right text-sm font-medium text-[#1d1d1f]">{fmt(rowBudgetCents(r))}</div>
                      : <input value={r.budget_amount} onChange={e => update(r.key, { budget_amount: e.target.value })} placeholder="$" className={amtCell} />}
                  </td>
                  <td className="px-1 py-1.5 bg-[#fffbeb]/40">
                    <input value={r.forecast_qty} onChange={e => update(r.key, { forecast_qty: e.target.value })} placeholder="qty" className={numCell} />
                  </td>
                  <td className="px-1 py-1.5 bg-[#fffbeb]/40">
                    <input value={r.forecast_rate} onChange={e => update(r.key, { forecast_rate: e.target.value })} placeholder="rate $" className={numCell} />
                  </td>
                  <td className="px-1 py-1.5 bg-[#fffbeb]/40">
                    {fqr
                      ? <div className="w-24 px-1.5 py-1 text-right text-sm font-medium text-[#1d1d1f]">{fmt(rowForecastCents(r) || 0)}</div>
                      : <input value={r.forecast_amount} onChange={e => update(r.key, { forecast_amount: e.target.value })} placeholder="= budget" className={amtCell} />}
                  </td>
                  <td className="px-3 py-1.5 text-right whitespace-nowrap">
                    {showActual ? (
                      <span className="font-medium text-[#1d1d1f]">
                        {fmt(actuals[r.category!] || 0)}
                        {catRowCount > 1 && <span className="block text-[9px] text-[#86868b] font-normal">category total</span>}
                      </span>
                    ) : r.category ? <span className="text-[10px] text-[#c7c7cc]">above</span> : <span className="text-[10px] text-[#c7c7cc]">-</span>}
                  </td>
                  <td className="px-2 py-1.5">
                    <button onClick={() => remove(r.key)} title="Remove line" className="text-[#c7c7cc] hover:text-red-500 text-lg leading-none">&times;</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-[#e5e5ea] bg-[#fafafa] font-semibold text-[#1d1d1f]">
              <td className="px-4 py-2">Total {title.toLowerCase()}</td>
              <td colSpan={3} className="px-3 py-2 text-right">{fmt(type === 'revenue' ? totals.budget.rev : totals.budget.exp)}</td>
              <td colSpan={3} className="px-3 py-2 text-right">{fmt(type === 'revenue' ? totals.forecast.rev : totals.forecast.exp)}</td>
              <td className="px-3 py-2 text-right">{fmt(type === 'revenue' ? actualRev : actualExp)}</td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );

  const net = {
    budget: totals.budget.rev - totals.budget.exp,
    forecast: totals.forecast.rev - totals.forecast.exp,
    actual: actualRev - actualExp,
  };

  return (
    <div className="p-4 sm:p-6 space-y-4 max-w-6xl">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <button onClick={onBack} className="text-sm text-[#005599] hover:text-[#003e79] font-medium">&larr; All events</button>
          <h1 className="text-xl font-bold text-[#1d1d1f] mt-1">{event.name}</h1>
          <p className="text-sm text-[#86868b]">
            {fmtDate(event.start_date)} - {fmtDate(event.end_date)}
            {teamSplit && teamSplit.approved_teams > 0 && (
              <span className="ml-2 text-[#005599]">
                {teamSplit.approved_teams} approved ({teamSplit.travel_teams} travel / {teamSplit.local_teams} local by team state)
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {savedAt && <span className="text-xs text-green-600">Saved {savedAt}</span>}
          {error && <span className="text-xs text-red-600">{error}</span>}
          <button onClick={save} disabled={saving}
            className="px-5 py-2 bg-[#003e79] text-white rounded-lg text-sm font-semibold hover:bg-[#005599] disabled:opacity-50 transition">
            {saving ? 'Saving...' : 'Save budget'}
          </button>
        </div>
      </div>

      {/* Net summary */}
      <div className="grid grid-cols-3 gap-3">
        {([['Budget net', net.budget], ['Forecast net', net.forecast], ['Actual net', net.actual]] as [string, number][]).map(([label, v]) => (
          <div key={label} className="bg-white rounded-xl border border-[#e5e5ea] px-4 py-3">
            <div className="text-[10px] uppercase tracking-wider text-[#86868b]">{label}</div>
            <div className={`text-xl font-bold ${v < 0 ? 'text-red-600' : 'text-[#1d1d1f]'}`}>{fmt(v)}</div>
          </div>
        ))}
      </div>

      {section('Revenue', revRows, 'revenue')}
      {section('Expenses', expRows, 'expense')}

      <p className="text-xs text-[#86868b]">
        Actuals pull live from registrations, the expense tracker and hotel rebates on the Financials page - they are never typed here.
        Link a line to a category with the small dropdown under its name so its actual shows up.
      </p>
    </div>
  );
}

/* ═══════════════ OVERVIEW (all events + company totals) ═══════════════ */
export default function BudgetPage() {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [year, setYear] = useState<string>('');
  const [season, setSeason] = useState<string>('');
  const [selectedEvent, setSelectedEvent] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('event');
  });

  const load = useCallback(async () => {
    setLoading(true);
    const qs = new URLSearchParams();
    if (year) qs.set('year', year);
    if (season) qs.set('season', season);
    try {
      const j = await fetch(`${API}/budget-overview?${qs}`, { headers: hdrs() }).then(r => r.json());
      if (j.success) setData(j.data);
    } catch (e) {}
    setLoading(false);
  }, [year, season]);
  useEffect(() => { if (!selectedEvent) load(); }, [load, selectedEvent]);

  const openEvent = (id: string) => {
    setSelectedEvent(id);
    try { window.history.pushState({}, '', `/admin/budget/?event=${id}`); } catch {}
  };
  const closeEvent = () => {
    setSelectedEvent(null);
    try { window.history.pushState({}, '', '/admin/budget/'); } catch {}
  };
  useEffect(() => {
    const onPop = () => setSelectedEvent(new URLSearchParams(window.location.search).get('event'));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  if (selectedEvent) return <EventBudgetEditor eventId={selectedEvent} onBack={closeEvent} />;

  const company = data?.company;
  const events: any[] = data?.events || [];

  return (
    <div className="p-4 sm:p-6 space-y-4 max-w-6xl">
      <div className="flex items-end justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-bold text-[#1d1d1f]">Budget, Forecast &amp; Actual</h1>
          <p className="text-sm text-[#86868b]">Plan each event, forecast as registrations come in, and track against the real numbers.</p>
        </div>
        <div className="flex gap-2">
          <select value={season} onChange={e => { setSeason(e.target.value); setYear(''); }}
            className="px-3 py-1.5 border border-[#e5e5ea] rounded-lg text-sm bg-white focus:outline-none focus:border-[#005599]">
            <option value="">All seasons</option>
            {(data?.filters?.seasons || []).map((s: string) => <option key={s} value={s}>{s}</option>)}
          </select>
          <select value={year} onChange={e => { setYear(e.target.value); setSeason(''); }}
            className="px-3 py-1.5 border border-[#e5e5ea] rounded-lg text-sm bg-white focus:outline-none focus:border-[#005599]">
            <option value="">All years</option>
            {(data?.filters?.years || []).map((y: string) => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
      </div>

      {/* Company rollup */}
      {company && (
        <div className="bg-gradient-to-r from-[#003e79] to-[#005599] rounded-xl p-4 sm:p-5 text-white">
          <div className="text-[10px] uppercase tracking-widest text-white/60 mb-3">
            Company total {season || year ? `- ${season || year}` : '- all events'}
          </div>
          <div className="grid grid-cols-3 gap-4">
            {(['budget', 'forecast', 'actual'] as const).map(k => (
              <div key={k}>
                <div className="text-xs uppercase tracking-wider text-white/70 font-semibold">{k}</div>
                <div className="text-2xl font-bold mt-0.5">{fmt(company[k].net_cents)}</div>
                <div className="text-[11px] text-white/60 mt-1">
                  Rev {fmt(company[k].revenue_cents)} &middot; Exp {fmt(company[k].expense_cents)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Events table */}
      {loading ? (
        <div className="text-[#86868b] py-10 text-center">Loading...</div>
      ) : (
        <div className="bg-white rounded-xl border border-[#e5e5ea] overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[10px] uppercase tracking-wider text-[#86868b] border-b border-[#e5e5ea]">
                <th className="text-left px-4 py-2.5">Event</th>
                <th className="text-right px-3 py-2.5">Teams</th>
                <th className="text-right px-3 py-2.5">Budget net</th>
                <th className="text-right px-3 py-2.5">Forecast net</th>
                <th className="text-right px-3 py-2.5">Actual net</th>
                <th className="text-right px-4 py-2.5">Actual vs budget</th>
              </tr>
            </thead>
            <tbody>
              {events.map(e => {
                const variance = e.actual.net_cents - e.budget.net_cents;
                return (
                  <tr key={e.id} onClick={() => openEvent(e.id)}
                    className="border-b border-[#f0f0f3] hover:bg-[#f5f8fc] cursor-pointer transition-colors">
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-[#1d1d1f]">{e.name}</div>
                      <div className="text-xs text-[#86868b]">
                        {fmtDate(e.start_date)}
                        {!e.has_budget && <span className="ml-2 text-amber-600 font-medium">no budget yet</span>}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right text-[#1d1d1f]">{e.team_count}</td>
                    <td className="px-3 py-2.5 text-right">{e.has_budget ? fmt(e.budget.net_cents) : <span className="text-[#c7c7cc]">-</span>}</td>
                    <td className="px-3 py-2.5 text-right">{e.has_budget ? fmt(e.forecast.net_cents) : <span className="text-[#c7c7cc]">-</span>}</td>
                    <td className={`px-3 py-2.5 text-right font-medium ${e.actual.net_cents < 0 ? 'text-red-600' : 'text-[#1d1d1f]'}`}>{fmt(e.actual.net_cents)}</td>
                    <td className={`px-4 py-2.5 text-right font-medium ${!e.has_budget ? 'text-[#c7c7cc]' : variance >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                      {e.has_budget ? (variance >= 0 ? '+' : '') + fmt(variance) : '-'}
                    </td>
                  </tr>
                );
              })}
              {events.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-10 text-center text-[#86868b]">No events for this filter.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-[#86868b]">Click an event to set its budget and forecast. Actuals come from paid registrations, the expense tracker and hotel rebates.</p>
    </div>
  );
}
