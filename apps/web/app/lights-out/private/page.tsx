'use client';

/*
  LIGHTS OUT - PRIVATE REGISTRATION (Chad, 12/8/26)
  Unlisted page. Staff send families a per-city link from the admin
  dashboard (?city=stl|chicago&key=...). The key bypasses the sold-out
  gate and the star/invite-code requirement server-side; a wrong or
  missing key gets a polite dead end. Payment is the normal live Stripe
  checkout - full $550 or $200 deposit.
*/

import { useEffect, useState } from 'react';
import { Oswald, Rajdhani } from 'next/font/google';

const oswald = Oswald({ subsets: ['latin'], weight: ['500', '600', '700'] });
const rajdhani = Rajdhani({ subsets: ['latin'], weight: ['500', '600', '700'] });

const API = (process.env.NEXT_PUBLIC_API_URL || 'https://uht.chad-157.workers.dev') + '/api/lights-out';

const CITY_COPY: Record<string, { name: string; when: string; accent: string }> = {
  stl: { name: 'ST. LOUIS', when: 'JUNE 11-13, 2027 · ST. LOUIS', accent: '#39ff14' },
  chicago: { name: 'CHICAGO', when: 'JUNE 4-6, 2027 · ROSEMONT (CHICAGO), IL', accent: '#a855f7' },
};

export default function PrivateRegisterPage() {
  const [city, setCity] = useState<string>('');
  const [pkey, setPkey] = useState<string>('');
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setCity(q.get('city') === 'chicago' ? 'chicago' : q.get('city') === 'stl' ? 'stl' : '');
    setPkey(q.get('key') || '');
    setReady(true);
  }, []);

  if (!ready) return <div className="min-h-screen bg-[#04091a]" />;

  const copy = CITY_COPY[city];
  if (!copy || !pkey) {
    return (
      <div className="min-h-screen bg-[#04091a] flex items-center justify-center px-6">
        <div className="max-w-md text-center">
          <p className={`${rajdhani.className} text-sm font-bold tracking-[0.35em] text-[#7fd8ff] mb-3`}>LIGHTS OUT INVITATIONAL</p>
          <p className="text-white/70 text-sm leading-relaxed">This page only works with a private invitation link. If someone from UHT sent you here, use their exact link - or reply to their email and we will send a fresh one.</p>
        </div>
      </div>
    );
  }

  return <PrivateForm city={city} pkey={pkey} copy={copy} />;
}

function PrivateForm({ city, pkey, copy }: { city: string; pkey: string; copy: { name: string; when: string; accent: string } }) {
  const [f, setF] = useState({ playerName: '', jerseyNumber: '', teamName: '', birthYear: '', position: '', jerseySize: '', teeSize: '', parentName: '', email: '', phone: '', payType: 'full' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k: string, v: string) => setF(prev => ({ ...prev, [k]: v }));

  const inputCls = 'w-full rounded-xl px-4 py-2.5 text-sm text-white bg-[#0a1228] border border-[#1d3a56] focus:outline-none placeholder:text-white/30';
  const optStyle = { color: '#111', backgroundColor: '#fff' } as const;

  const submit = async () => {
    setError('');
    if (f.playerName.trim().length < 2 || f.teamName.trim().length < 2 || f.parentName.trim().length < 2 || !/^\S+@\S+\.\S+$/.test(f.email)) {
      setError('Please fill in the player, team, parent name and a valid email.');
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`${API}/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          playerName: f.playerName.trim(), jerseyNumber: f.jerseyNumber || undefined, teamName: f.teamName.trim(),
          birthYear: f.birthYear || undefined, position: f.position || undefined,
          jerseySize: f.jerseySize || undefined, teeSize: f.teeSize || undefined,
          parentName: f.parentName.trim(), email: f.email.trim(), phone: f.phone || undefined,
          payType: f.payType, location: city, privateKey: pkey,
        }),
      });
      const j = await res.json();
      if (j.success && j.data?.checkoutUrl) { window.location.href = j.data.checkoutUrl; return; }
      setError(j.error || 'Something went wrong - please try again.');
    } catch { setError('Network hiccup - please try again.'); }
    setBusy(false);
  };

  return (
    <div className="min-h-screen bg-[#04091a] px-4 py-10 sm:py-14">
      <div className="max-w-xl mx-auto">
        <div className="text-center mb-8">
          <p className={`${rajdhani.className} text-xs font-bold tracking-[0.4em] text-[#7fd8ff] mb-2`}>PRIVATE INVITATION</p>
          <h1 className={`${oswald.className} text-4xl sm:text-5xl font-bold text-white`} style={{ textShadow: `0 0 30px ${copy.accent}66` }}>
            LIGHTS OUT <span style={{ color: copy.accent }}>{copy.name}</span>
          </h1>
          <p className={`${rajdhani.className} mt-2 text-sm font-semibold tracking-[0.25em] text-white/60`}>{copy.when}</p>
          <p className="text-white/60 text-[13px] leading-relaxed mt-4 max-w-md mx-auto">
            You were personally invited - this private page registers your player directly, no waitlist. Dark arena, glowing ice, and every player keeps the custom glow jerseys, collector stick and glow puck.
          </p>
        </div>

        <div className="rounded-3xl p-5 sm:p-7 space-y-3" style={{ background: 'rgba(10,18,40,.75)', border: `1px solid ${copy.accent}55` }}>
          <input className={inputCls} placeholder="Player full name *" value={f.playerName} onChange={(e) => set('playerName', e.target.value)} />
          <div className="grid grid-cols-2 gap-3">
            <input className={inputCls} placeholder="Jersey number" value={f.jerseyNumber} onChange={(e) => set('jerseyNumber', e.target.value)} />
            <input className={inputCls} placeholder="Current team *" value={f.teamName} onChange={(e) => set('teamName', e.target.value)} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <input className={inputCls} placeholder="Birth year" value={f.birthYear} onChange={(e) => set('birthYear', e.target.value)} />
            <select className={inputCls} value={f.position} onChange={(e) => set('position', e.target.value)} style={{ color: f.position ? '#fff' : 'rgba(255,255,255,.35)' }}>
              <option value="" style={optStyle}>Position</option>
              {['Forward', 'Defense', 'Goalie'].map(p => <option key={p} value={p} style={optStyle}>{p}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <select className={inputCls} value={f.jerseySize} onChange={(e) => set('jerseySize', e.target.value)} style={{ color: f.jerseySize ? '#fff' : 'rgba(255,255,255,.35)' }}>
              <option value="" style={optStyle}>Jersey size</option>
              {['Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult S', 'Adult M', 'Adult L', 'Adult XL', 'Adult XXL', 'Goalie Cut Youth S', 'Goalie Cut Youth M', 'Goalie Cut Youth L', 'Goalie Cut Youth XL', 'Goalie Cut Adult S', 'Goalie Cut Adult M', 'Goalie Cut Adult L', 'Goalie Cut Adult XL', 'Goalie Cut Adult XXL'].map(p => <option key={p} value={p} style={optStyle}>{p}</option>)}
            </select>
            <select className={inputCls} value={f.teeSize} onChange={(e) => set('teeSize', e.target.value)} style={{ color: f.teeSize ? '#fff' : 'rgba(255,255,255,.35)' }}>
              <option value="" style={optStyle}>Tee size</option>
              {['Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult S', 'Adult M', 'Adult L', 'Adult XL', 'Adult XXL'].map(p => <option key={p} value={p} style={optStyle}>{p}</option>)}
            </select>
          </div>
          <input className={inputCls} placeholder="Parent / guardian name *" value={f.parentName} onChange={(e) => set('parentName', e.target.value)} />
          <div className="grid grid-cols-2 gap-3">
            <input className={inputCls} type="email" placeholder="Email *" value={f.email} onChange={(e) => set('email', e.target.value)} />
            <input className={inputCls} type="tel" placeholder="Phone" value={f.phone} onChange={(e) => set('phone', e.target.value)} />
          </div>

          <div className="grid grid-cols-2 gap-3 pt-1">
            {([['full', 'PAY IN FULL', '$550', 'Everything locked in today'], ['deposit', 'DEPOSIT', '$200', 'Non-refundable · $350 due before the event']] as [string, string, string, string][]).map(([val, label, price, sub]) => (
              <button key={val} type="button" onClick={() => set('payType', val)}
                className="rounded-2xl px-3 py-3 text-left transition"
                style={f.payType === val
                  ? { background: `${copy.accent}1a`, border: `1.5px solid ${copy.accent}` }
                  : { background: 'rgba(255,255,255,.04)', border: '1.5px solid rgba(255,255,255,.14)' }}>
                <span className={`${rajdhani.className} block text-sm font-bold tracking-[0.15em] ${f.payType === val ? 'text-white' : 'text-white/60'}`}>{label}</span>
                <span className={`${rajdhani.className} block text-2xl font-bold ${f.payType === val ? 'text-white' : 'text-white/70'}`}>{price}</span>
                <span className="block text-[10px] text-white/45 leading-tight mt-0.5">{sub}</span>
              </button>
            ))}
          </div>

          {error && <p className="text-[#ff6b6b] text-xs font-semibold">{error}</p>}
          <button onClick={submit} disabled={busy}
            className="w-full py-3.5 rounded-full text-sm font-black text-[#04091a] hover:brightness-110 transition disabled:opacity-60"
            style={{ background: `linear-gradient(90deg, ${copy.accent}, #7fd8ff)`, boxShadow: `0 0 30px ${copy.accent}44` }}>
            {busy ? 'STARTING CHECKOUT…' : f.payType === 'deposit' ? 'REGISTER + PAY $200 DEPOSIT' : 'REGISTER + PAY $550'}
          </button>
          <p className="text-white/35 text-[11px] text-center">Secure checkout by Stripe. Questions? Reply to the email that sent you this link.</p>
        </div>
      </div>
    </div>
  );
}
