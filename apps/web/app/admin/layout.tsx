'use client';
import { usePathname, useRouter } from 'next/navigation';
import { useState, useEffect, useCallback } from 'react';
import RoleSwitcher from '../components/RoleSwitcher';

const ADMIN_ROLES = ['admin', 'director'];

// Admin pages are operated one-handed at the rink: lock page zoom so the
// view can't drift side to side (restored when leaving the admin section)
function useAdminViewportLock() {
  useEffect(() => {
    let meta = document.querySelector('meta[name="viewport"]') as HTMLMetaElement | null;
    const prev = meta?.content || 'width=device-width, initial-scale=1';
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'viewport';
      document.head.appendChild(meta);
    }
    meta.content = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no';
    return () => { if (meta) meta.content = prev; };
  }, []);
}
const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'https://uht.chad-157.workers.dev';

function readUserName(): string {
  if (typeof window === 'undefined') return '';
  try {
    const stored = localStorage.getItem('uht_user');
    if (stored) {
      const u = JSON.parse(stored);
      return u.firstName || u.first_name || '';
    }
  } catch {}
  return '';
}

function checkAdminAccess(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const token = localStorage.getItem('uht_token');
    if (!token) return false;
    const stored = localStorage.getItem('uht_user');
    if (!stored) return false;
    const u = JSON.parse(stored);
    const roles: string[] = u.roles || [];
    return roles.some((r: string) => ADMIN_ROLES.includes(r));
  } catch {}
  return false;
}

const ADMIN_NAV_SECTIONS: { title: string | null; items: { name: string; href: string }[] }[] = [
  {
    title: null,
    items: [{ name: 'Overview', href: '/admin' }],
  },
  {
    title: 'Tournaments',
    items: [
      { name: 'Events', href: '/admin/events' },
      { name: 'Registrations', href: '/admin/registrations' },
      { name: 'Schedule Builder', href: '/admin/schedule' },
      { name: 'Referees', href: '/admin/referees' },
      { name: 'Penalties', href: '/admin/penalties' },
      { name: 'Lights Out', href: '/admin/lights-out' },
      { name: 'RSVPs', href: '/admin/rsvps' },
    ],
  },
  {
    title: 'People',
    items: [
      { name: 'Teams', href: '/admin/teams' },
      { name: 'Team Map', href: '/admin/team-map' },
      { name: 'Organizations', href: '/admin/organizations' },
      { name: 'Users', href: '/admin/users' },
      { name: 'App Users', href: '/admin/app-users' },
      { name: 'Contacts', href: '/admin/contacts' },
      { name: 'Inquiries', href: '/admin/inquiries' },
      { name: 'Surveys', href: '/admin/surveys' },
    ],
  },
  {
    title: 'Money',
    items: [
      { name: 'Financials', href: '/admin/financials' },
      { name: 'Budget & Forecast', href: '/admin/budget' },
      { name: 'Coupon Codes', href: '/admin/coupons' },
      { name: 'Shop', href: '/admin/shop' },
      { name: 'Sponsors', href: '/admin/sponsors' },
    ],
  },
  {
    title: 'Communication',
    items: [
      { name: 'Email Campaigns', href: '/admin/email' },
      { name: 'Marketing', href: '/admin/marketing' },
      { name: 'Push Notifications', href: '/admin/notifications' },
    ],
  },
  {
    title: 'Locations',
    items: [
      { name: 'Hotels', href: '/admin/hotels' },
      { name: 'Venues', href: '/admin/venues' },
      { name: 'Book Ice', href: '/admin/ice' },
    ],
  },
  {
    title: 'Site',
    items: [
      { name: 'Web Updates', href: '/admin/web-updates' },
      { name: 'Reports', href: '/admin/reports' },
      { name: 'FAQs', href: '/admin/faqs' },
      { name: 'Settings', href: '/admin/settings' },
    ],
  },
];

// Sections/items hidden from data-restricted staff (server enforces the real
// block — this just avoids dead links and confusing 403s)
const RESTRICTED_HIDDEN_ITEMS = ['Contacts', 'Users', 'App Users', 'Financials', 'Budget & Forecast',
  // Entire Site section hidden for restricted staff (Chad, 9/14)
  'Web Updates', 'Reports', 'FAQs', 'Settings'];

function readDataRestricted(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const u = JSON.parse(localStorage.getItem('uht_user') || '{}');
    return u.data_restricted === 1;
  } catch {}
  return false;
}

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  useAdminViewportLock();
  const pathname = usePathname();
  const router = useRouter();
  const [userName, setUserName] = useState(readUserName);
  const [dataRestricted, setDataRestricted] = useState(false);
  useEffect(() => { setDataRestricted(readDataRestricted()); }, []);

  // First-load profiler: the reported 10s+ first loads never reproduce in
  // server-side measurements, so capture the browser's own timings once per
  // session and post them for diagnosis. Fires 8s after mount so page data
  // fetches are included; removable once the slow path is identified.
  useEffect(() => {
    try {
      if (sessionStorage.getItem('uht-perf-logged')) return;
      sessionStorage.setItem('uht-perf-logged', '1');
    } catch { return; }
    const timer = setTimeout(() => {
      try {
        const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        const res = (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
          .filter(r => r.duration > 80)
          .sort((a, b) => b.duration - a.duration)
          .slice(0, 25)
          .map(r => ({
            url: r.name.replace(/^https?:\/\//, '').slice(0, 140),
            type: r.initiatorType,
            start: Math.round(r.startTime),
            dur: Math.round(r.duration),
            size: (r as any).transferSize || 0,
          }));
        const conn = (navigator as any).connection || {};
        const trace = {
          nav: nav ? {
            redirect: Math.round(nav.redirectEnd - nav.redirectStart),
            dns: Math.round(nav.domainLookupEnd - nav.domainLookupStart),
            tcp: Math.round(nav.connectEnd - nav.connectStart),
            ttfb: Math.round(nav.responseStart - nav.requestStart),
            download: Math.round(nav.responseEnd - nav.responseStart),
            domInteractive: Math.round(nav.domInteractive),
            domComplete: Math.round(nav.domComplete),
            loadEvent: Math.round(nav.loadEventEnd),
            navType: nav.type,
          } : null,
          slowest: res,
          net: { type: conn.effectiveType || '', rtt: conn.rtt || 0, downlink: conn.downlink || 0 },
          screen: `${window.screen.width}x${window.screen.height}`,
          standalone: (navigator as any).standalone === true,
        };
        const token = localStorage.getItem('uht_token');
        fetch('https://uht.chad-157.workers.dev/api/analytics/perf-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ page: window.location.pathname, trace }),
          keepalive: true,
        }).catch(() => {});
      } catch {}
    }, 8000);
    return () => clearTimeout(timer);
  }, []);
  const [hasAccess, setHasAccess] = useState<boolean | null>(null);
  // Mobile: the 224px sidebar eats most of a phone screen, so it becomes a
  // slide-in drawer, hidden by default. Unchanged on md and up.
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  // Desktop: collapsible sidebar for wide tables (participants etc.), remembered
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('uht_admin_nav_collapsed') === '1';
  });
  const toggleNavCollapsed = () => {
    setNavCollapsed(c => {
      try { localStorage.setItem('uht_admin_nav_collapsed', c ? '0' : '1'); } catch {}
      return !c;
    });
  };

  // Collapsible sidebar sections — remembered across visits
  const [openSections, setOpenSections] = useState<Record<string, boolean>>(() => {
    if (typeof window === 'undefined') return {};
    try { return JSON.parse(localStorage.getItem('uht_admin_nav_open') || '{}'); } catch { return {}; }
  });
  const toggleSection = (title: string, currentlyOpen: boolean) => {
    setOpenSections(prev => {
      const next = { ...prev, [title]: !currentlyOpen };
      try { localStorage.setItem('uht_admin_nav_open', JSON.stringify(next)); } catch {}
      return next;
    });
  };

  const refreshName = useCallback(() => setUserName(readUserName()), []);

  useEffect(() => {
    window.addEventListener('storage', refreshName);
    refreshName();
    return () => window.removeEventListener('storage', refreshName);
  }, [refreshName]);

  useEffect(() => {
    const token = localStorage.getItem('uht_token');
    if (!token) {
      window.location.href = '/login?redirect=' + encodeURIComponent(pathname);
      return;
    }

    // The cached login payload goes stale when roles change after sign-in
    // (Nick's director grant, restrictions added/removed). Trust the cache for
    // instant paint, but always confirm with the server — it both rescues
    // stale-cache users and evicts revoked ones without a re-login.
    const cachedAllowed = checkAdminAccess();
    if (cachedAllowed) setHasAccess(true);

    fetch(`${API_BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.json())
      .then((j: any) => {
        if (!j?.success) return; // network/API hiccup — keep the cached verdict
        const roles: string[] = j.data?.roles || [];
        const restricted = j.data?.data_restricted === 1;
        try {
          const u = JSON.parse(localStorage.getItem('uht_user') || '{}');
          localStorage.setItem('uht_user', JSON.stringify({ ...u, roles, data_restricted: restricted ? 1 : 0 }));
        } catch {}
        setDataRestricted(restricted);
        const allowed = roles.some((r: string) => ADMIN_ROLES.includes(r));
        setHasAccess(allowed);
        if (!allowed) window.location.href = '/dashboard';
      })
      .catch(() => {
        // Offline/API down: fall back to the cached check
        if (!cachedAllowed) window.location.href = '/dashboard';
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { setMobileNavOpen(false); }, [pathname]);

  if (hasAccess === null) {
    return <div className="min-h-screen bg-[#fafafa] flex items-center justify-center"><div className="text-[#86868b]">Loading...</div></div>;
  }
  if (!hasAccess) {
    return <div className="min-h-screen bg-[#fafafa] flex items-center justify-center"><div className="text-[#86868b]">Redirecting...</div></div>;
  }

  return (
    <div className="min-h-screen bg-[#fafafa]">
      {/* Header */}
      <header className="bg-gradient-to-r from-[#003e79] to-[#005599] h-14 flex items-center px-4 sm:px-6 justify-between shadow-sm sticky top-0 z-40">
        <div className="flex items-center gap-2 min-w-0">
          <button
            onClick={() => setMobileNavOpen(o => !o)}
            aria-label={mobileNavOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={mobileNavOpen}
            className="md:hidden -ml-2 p-2 rounded-lg text-white/80 active:bg-white/10 transition"
          >
            <svg className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              {mobileNavOpen
                ? <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                : <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />}
            </svg>
          </button>
          <a href="/" className="flex items-center gap-3 min-w-0">
            <img src="/uht-logo.png" alt="UHT" className="h-8 w-auto" />
            <span className="text-white font-semibold truncate">Ultimate Tournaments</span>
          </a>
        </div>
        <div className="flex items-center gap-3">
          {userName && (
            <span className="text-white text-sm font-medium hidden sm:inline">
              Hi, {userName}
            </span>
          )}
          <span className="text-white/30 hidden sm:inline">|</span>
          <RoleSwitcher />
          <span className="text-white/30 hidden sm:inline">|</span>
          <button onClick={() => { localStorage.removeItem('uht_token'); localStorage.removeItem('uht_user'); localStorage.removeItem('uht_role'); window.location.href = '/login'; }} className="text-white/60 text-sm hover:text-white transition-colors font-medium">Sign out</button>
        </div>
      </header>

      {/* Backdrop for the mobile drawer */}
      {mobileNavOpen && (
        <div
          onClick={() => setMobileNavOpen(false)}
          className="md:hidden fixed inset-0 top-14 bg-black/40 z-30"
          aria-hidden="true"
        />
      )}

      <div className="flex">
        {/* Collapsed rail (desktop): thin strip with an expand chevron */}
        {navCollapsed && (
          <div className="hidden md:flex w-8 bg-[#003e79] border-r border-[#00335f] min-h-[calc(100vh-3.5rem)] flex-shrink-0 justify-center pt-4">
            <button onClick={toggleNavCollapsed} title="Show menu"
              className="w-6 h-6 rounded-lg text-white/60 hover:bg-white/10 hover:text-white transition flex items-center justify-center">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
            </button>
          </div>
        )}
        {/* Sidebar — static column on md+, slide-in drawer below that */}
        <aside
          className={
            "w-56 bg-[#003e79] border-r border-[#00335f] min-h-[calc(100vh-3.5rem)] py-5 px-3 flex-shrink-0 " +
            (navCollapsed ? "md:hidden " : "") +
            "max-md:fixed max-md:top-14 max-md:left-0 max-md:bottom-0 max-md:z-40 max-md:overflow-y-auto " +
            "max-md:shadow-xl max-md:transition-transform " +
            (mobileNavOpen ? "max-md:translate-x-0" : "max-md:-translate-x-full")
          }
        >
          <div className="hidden md:flex justify-end mb-1 -mt-2">
            <button onClick={toggleNavCollapsed} title="Hide menu (more room for tables)"
              className="w-6 h-6 rounded-lg text-white/40 hover:bg-white/10 hover:text-white transition flex items-center justify-center">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" /></svg>
            </button>
          </div>
          <nav>
            {ADMIN_NAV_SECTIONS
              .map(s => dataRestricted
                ? { ...s, items: s.items.filter(i => !RESTRICTED_HIDDEN_ITEMS.includes(i.name)) }
                : s)
              .filter(s => s.items.length > 0)
              .map((section, si) => {
              // '/admin' (Overview) must match exactly — startsWith would light it up on every admin page
              const itemActive = (href: string) =>
                pathname === href || pathname === `${href}/` || (href !== '/admin' && pathname.startsWith(href));
              const sectionHasActive = section.items.some((item) => itemActive(item.href));
              // Explicit user choice wins; otherwise default open for the active section
              const isOpen = !section.title
                || (section.title in openSections ? !!openSections[section.title] : sectionHasActive);
              return (
                <div key={section.title || 'top'} className={si === 0 ? '' : 'mt-2'}>
                  {section.title && (
                    <button
                      onClick={() => toggleSection(section.title!, isOpen)}
                      className="w-full flex items-center justify-between px-3 py-1.5 rounded-lg text-[10px] font-semibold uppercase tracking-widest text-white/50 hover:bg-white/10 hover:text-white transition-colors"
                    >
                      {section.title}
                      <svg
                        className={`w-3 h-3 transition-transform ${isOpen ? 'rotate-90' : ''}`}
                        fill="none" stroke="currentColor" viewBox="0 0 24 24"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M9 5l7 7-7 7" />
                      </svg>
                    </button>
                  )}
                  {isOpen && (
                    <div className="space-y-0.5 mt-0.5">
                      {section.items.map((item) => {
                        const isActive = itemActive(item.href);
                        return (
                          <a
                            key={item.name}
                            href={item.href}
                            onClick={() => setMobileNavOpen(false)}
                            className={
                              "block px-3 py-1.5 rounded-lg text-sm transition-colors " +
                              (isActive
                                ? "bg-white/15 text-white font-semibold"
                                : "text-white/70 hover:bg-white/10 hover:text-white")
                            }
                          >
                            {item.name}
                          </a>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </nav>
        </aside>

        {/* Main content */}
        <main className="flex-1 overflow-y-auto">{children}</main>
      </div>
    </div>
  );
}
