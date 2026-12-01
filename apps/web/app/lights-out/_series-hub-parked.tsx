'use client';

/*
  PARKED - the Lights Out Series hub (two-city landing). Chicago goes live
  first on its own page; after the waitlist's 5-day head start, copy this
  file over ./page.tsx (it is byte-for-byte the hub as last deployed to the
  preview branch) and relink the Chicago page's back-link.
*/

/*
  LIGHTS OUT INVITATIONAL - hub page. One brand, two cities: St. Louis
  (sold out in 7 days) and Chicago (the second location the waitlist was
  promised). Each city has its own landing + registration page under
  /lights-out/st-louis/ and /lights-out/chicago/.

  Old emails link to /lights-out/?reg=... (Stripe return), ?invite=CODE and
  ?register=1 - those were all St. Louis, so the hub forwards any such
  query straight to the St. Louis page before painting anything.
*/

/* eslint-disable react/no-unescaped-entities */

import { useEffect } from 'react';
import { Oswald, Rajdhani } from 'next/font/google';

const oswald = Oswald({ subsets: ['latin'], weight: ['700'] });
const rajdhani = Rajdhani({ subsets: ['latin'], weight: ['500', '600', '700'] });

export default function LightsOutHubPage() {
  // Legacy deep links (Stripe success, invite codes, register buttons in old
  // emails) all predate Chicago - send them to the St. Louis page untouched
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get('reg') || q.get('session_id') || q.get('invite') || q.get('register') || q.get('cancelled')) {
      window.location.replace('/lights-out/st-louis/' + window.location.search);
    }
  }, []);

  return (
    <div className="min-h-screen bg-[#04091a] text-white overflow-hidden" style={{ fontFamily: 'ui-sans-serif, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif' }}>
      <style>{`
        @keyframes loPulse { 0%,100% { opacity: .55 } 50% { opacity: 1 } }
        @keyframes loFloat { 0%,100% { transform: translateY(0) } 50% { transform: translateY(-10px) } }
        .lo-glow { text-shadow: 0 0 12px rgba(0,204,255,.9), 0 0 40px rgba(0,204,255,.55), 0 0 90px rgba(0,204,255,.3); }
        .lo-glow-green { text-shadow: 0 0 12px rgba(57,255,20,.9), 0 0 42px rgba(57,255,20,.45); }
        .lo-glow-amber { text-shadow: 0 0 12px rgba(255,184,77,.9), 0 0 42px rgba(255,184,77,.45); }
        .lo-glow-purple { text-shadow: 0 0 12px rgba(168,85,247,.9), 0 0 42px rgba(168,85,247,.45); }
        .lo-card { background: rgba(10,18,40,.78); border: 1px solid rgba(0,204,255,.22); box-shadow: 0 0 24px rgba(0,204,255,.07) inset; }
      `}</style>

      {/* dark arena photo backdrop */}
      <div aria-hidden className="pointer-events-none fixed inset-0 bg-cover bg-center" style={{ backgroundImage: "url('/lights-out-arena.jpg')" }} />
      <div aria-hidden className="pointer-events-none fixed inset-0" style={{ background: 'linear-gradient(180deg, rgba(4,9,26,.84) 0%, rgba(4,9,26,.6) 35%, rgba(4,9,26,.68) 70%, rgba(4,9,26,.92) 100%)' }} />
      <div aria-hidden className="pointer-events-none fixed inset-0">
        <div className="absolute -top-32 -left-32 w-[480px] h-[480px] rounded-full" style={{ background: 'radial-gradient(circle, rgba(0,204,255,.16), transparent 65%)' }} />
        <div className="absolute top-1/3 -right-40 w-[520px] h-[520px] rounded-full" style={{ background: 'radial-gradient(circle, rgba(168,85,247,.13), transparent 65%)' }} />
        <div className="absolute bottom-0 left-1/4 w-[560px] h-[420px] rounded-full" style={{ background: 'radial-gradient(circle, rgba(57,255,20,.07), transparent 65%)' }} />
      </div>

      <div className="relative max-w-5xl mx-auto px-5">
        {/* HERO */}
        <div className="text-center pt-14 pb-12">
          <img
            src="/lights-out-series-logo.png"
            alt="UHT Lights Out Series"
            className="w-[280px] sm:w-[360px] max-w-full mx-auto mb-8"
            style={{ filter: 'drop-shadow(0 0 28px rgba(57,255,20,.3)) drop-shadow(0 0 60px rgba(0,204,255,.18))', animation: 'loFloat 7s ease-in-out infinite' }}
          />
          <p className={`${rajdhani.className} text-sm font-semibold tracking-[0.5em] text-[#7fd8ff]/70 mb-3`}>UHT PRESENTS</p>
          <h1 className={`${oswald.className} text-5xl sm:text-6xl lg:text-7xl font-bold uppercase tracking-tight leading-[0.95] text-white`}>
            <span className="bg-gradient-to-r from-[#39ff14] via-[#8aff5e] to-[#d9ffc4] bg-clip-text text-transparent">LIGHTS OUT</span> SERIES
          </h1>
          <p className={`${rajdhani.className} mt-5 text-2xl sm:text-3xl font-bold tracking-[0.18em] text-white lo-glow`}>ONE WEEKEND. TWO CITIES.</p>
          <p className="mt-4 text-lg text-white/60 leading-relaxed max-w-2xl mx-auto">
            The arena goes dark. The ice glows. St. Louis sold out in 7 days - so we went and got a second rink.
            Pick your city below.
          </p>
        </div>

        {/* TWO CITY CARDS */}
        <div className="grid md:grid-cols-2 gap-6 pb-16">
          {/* CHICAGO - open, so it leads */}
          <a href="/lights-out/chicago/" className="lo-card group rounded-3xl p-7 sm:p-9 flex flex-col text-left transition-all hover:-translate-y-1"
            style={{ borderColor: 'rgba(168,85,247,.5)', boxShadow: '0 0 40px rgba(168,85,247,.14)' }}>
            <div className="inline-flex items-center gap-2.5 px-4 py-1.5 rounded-full self-start mb-6" style={{ background: 'rgba(57,255,20,.1)', border: '1px solid rgba(57,255,20,.55)', animation: 'loPulse 2.4s ease-in-out infinite' }}>
              <span className="w-2 h-2 rounded-full bg-[#39ff14]" />
              <span className={`${rajdhani.className} text-[13px] font-bold tracking-[0.3em] pl-[0.3em] text-[#39ff14]`}>NEW - REGISTRATION OPEN</span>
            </div>
            <div className="w-full h-52 flex items-center justify-center rounded-2xl mb-6" style={{ border: '1px solid rgba(57,255,20,.25)', background: 'rgba(4,9,26,.45)' }}>
              <img src="/lights-out-chicago-logo.png" alt="Lights Out Invitational Chicago logo" loading="lazy"
                className="h-48 object-contain" style={{ filter: 'drop-shadow(0 0 22px rgba(57,255,20,.3))' }} />
            </div>
            <h2 className={`${oswald.className} text-5xl sm:text-6xl font-bold uppercase tracking-tight leading-[0.95] mb-2`}>
              <span className="bg-gradient-to-r from-[#a855f7] via-[#c88bff] to-[#ecd9ff] bg-clip-text text-transparent">CHICAGO</span>
            </h2>
            <p className={`${rajdhani.className} text-[#c88bff] text-base font-semibold tracking-[0.25em] mb-4`}>ROSEMONT (CHICAGO), IL &middot; JUNE 4-6, 2027</p>
            <p className="text-white/65 text-sm leading-relaxed mb-3 flex-1">
              The second location the waitlist was promised. Same dark arena, same glowing ice, all-new
              custom Chicago-edition jerseys and swag. June 4-6, 2027 - spots will not wait.
            </p>
            <p className={`${rajdhani.className} text-white/50 text-sm font-semibold tracking-[0.15em] mb-6`}>$550 PER PLAYER &middot; $200 DEPOSIT HOLDS A SPOT &middot; ALL SWAG INCLUDED</p>
            <span className={`${rajdhani.className} inline-flex items-center justify-center gap-2 px-8 py-3.5 rounded-full text-base font-bold tracking-[0.12em] text-[#04091a] group-hover:brightness-110 transition self-start`}
              style={{ background: 'linear-gradient(90deg,#a855f7,#00ccff)', boxShadow: '0 0 34px rgba(168,85,247,.35)' }}>
              REGISTER NOW
              <svg className="w-5 h-5 group-hover:translate-x-1 transition-transform" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
            </span>
          </a>

          {/* ST. LOUIS - sold out */}
          <a href="/lights-out/st-louis/" className="lo-card group rounded-3xl p-7 sm:p-9 flex flex-col text-left transition-all hover:-translate-y-1"
            style={{ borderColor: 'rgba(255,184,77,.45)', boxShadow: '0 0 40px rgba(255,184,77,.1)' }}>
            <div className="inline-flex items-center gap-2.5 px-4 py-1.5 rounded-full self-start mb-6" style={{ background: 'rgba(255,184,77,.1)', border: '1px solid rgba(255,184,77,.55)' }}>
              <span className="w-2 h-2 rounded-full bg-[#ffb84d]" />
              <span className={`${rajdhani.className} text-[13px] font-bold tracking-[0.3em] pl-[0.3em] text-[#ffb84d]`}>SOLD OUT IN 7 DAYS</span>
            </div>
            <div className="w-full h-52 flex items-center justify-center rounded-2xl mb-6" style={{ border: '1px solid rgba(255,184,77,.25)', background: 'rgba(4,9,26,.45)' }}>
              <img src="/lights-out-logo.png" alt="Lights Out Invitational St. Louis logo" loading="lazy"
                className="h-44 object-contain" style={{ filter: 'drop-shadow(0 0 22px rgba(0,204,255,.35))' }} />
            </div>
            <h2 className={`${oswald.className} text-5xl sm:text-6xl font-bold uppercase tracking-tight leading-[0.95] mb-2`}>
              <span className="bg-gradient-to-r from-[#39ff14] via-[#8aff5e] to-[#d9ffc4] bg-clip-text text-transparent">ST. LOUIS</span>
            </h2>
            <p className={`${rajdhani.className} text-[#7fd8ff] text-base font-semibold tracking-[0.25em] mb-4`}>JUNE 11-13, 2027 &middot; ST. LOUIS, MO</p>
            <p className="text-white/65 text-sm leading-relaxed mb-3 flex-1">
              The first-ever glow-in-the-dark hockey tournament filled every single spot in one week.
              The waitlist is the only way in if a spot opens up.
            </p>
            <p className={`${rajdhani.className} text-white/50 text-sm font-semibold tracking-[0.15em] mb-6`}>EVERY SPOT CLAIMED &middot; WAITLIST OPEN</p>
            <span className={`${rajdhani.className} inline-flex items-center justify-center gap-2 px-8 py-3.5 rounded-full text-base font-bold tracking-[0.12em] border border-white/25 text-white/85 group-hover:border-[#ffb84d] group-hover:text-white transition self-start`}>
              VIEW EVENT + WAITLIST
              <svg className="w-5 h-5 group-hover:translate-x-1 transition-transform" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
            </span>
          </a>
        </div>

        {/* HOW YOU GET IN - shared across both cities */}
        <div className="text-center pb-7">
          <h2 className={`${rajdhani.className} text-3xl sm:text-4xl font-bold tracking-[0.12em] lo-glow`}>HOW YOU GET IN</h2>
          <p className="text-white/55 text-sm mt-2">Same rules in both cities - invites are earned, not bought.</p>
        </div>
        <div className="grid sm:grid-cols-3 gap-4 pb-16">
          {[
            ['1', 'EARN A STAR', 'Get named one of the Three Stars at any UHT tournament game. Every star earns an invite.', '#00ccff'],
            ['2', 'GET THE CALL', 'Invitations arrive through the UHT app and email. Family and fans welcome in the stands.', '#a855f7'],
            ['3', 'GET YOUR TEAM', 'No team entry needed - we place every player on a balanced team by age and position. Show up and shine.', '#39ff14'],
          ].map(([n, t, d, c]) => (
            <div key={t as string} className="lo-card rounded-2xl p-6 transition-all">
              <div className="flex items-center gap-3 mb-3">
                <span className={`${rajdhani.className} w-8 h-8 rounded-full flex items-center justify-center text-base font-bold shrink-0`} style={{ color: c as string, border: `1.5px solid ${c}66`, background: `${c}14` }}>{n}</span>
                <p className={`${rajdhani.className} text-lg font-bold tracking-[0.18em]`} style={{ color: c as string }}>{t}</p>
              </div>
              <p className="text-sm text-white/70 leading-relaxed">{d}</p>
            </div>
          ))}
        </div>

        <div className={`${rajdhani.className} flex flex-col sm:flex-row items-center justify-center gap-3 pb-14`}>
          <a href="/three-stars" className="px-8 py-3 rounded-full text-base font-semibold tracking-[0.12em] border border-white/25 text-white/85 hover:border-[#00ccff] hover:text-white transition">MEET THE THREE STARS</a>
          <a href="/events" className="px-8 py-3 rounded-full text-base font-semibold tracking-[0.12em] border border-white/25 text-white/85 hover:border-[#00ccff] hover:text-white transition">SEE UPCOMING UHT EVENTS</a>
        </div>

        <p className="text-center text-[11px] text-white/35 pb-10">Ultimate Hockey Tournaments &middot; Lights Out Series &middot; St. Louis &middot; Chicago</p>
      </div>
    </div>
  );
}
