import { Routes, Route, NavLink, Navigate, useNavigate, useLocation, Link } from "react-router";
import { useTheme } from "next-themes";
import { useQuery, useMutation } from "convex/react";
import { Suspense, lazy, useEffect, useMemo, useState, type ComponentType, type LazyExoticComponent } from "react";
import { useCached } from "@/hooks/useCached";
import { useAdminEvent, useCurrentEvent } from "@/hooks/useCurrentEvent";
import { useAuthActions, useConvexAuth } from "@convex-dev/auth/react";
import { api } from "../convex/_generated/api";
import { purgeLegacyTbaKey } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Moon,
  Sun,
  LayoutDashboard,
  ClipboardList,
  Columns,
  Settings,
  WrenchIcon,
  LogOut,
  User,
  Users,
  Inbox,
  Wifi,
  WifiOff,
  CloudOff,
  RefreshCw,
  CalendarDays,
  BarChart2,
  QrCode,
  MoreHorizontal,
  X,
  DollarSign,
} from "lucide-react";
import { useOfflineSync } from "@/hooks/useOfflineSync";
import { useEventPackSync } from "@/hooks/useEventPack";
import { clearAllPacks, withTimeout } from "@/lib/eventPack";
import { clearSubmissionCache } from "@/lib/submissionSync";
import { useBackendReachable } from "@/hooks/useBackendReachable";
import { useUIStore } from "@/store/uiStore";

import { resolveAuthGate, type AccessStatus } from "@/lib/authGate";

// ─── Route pages (code-split) ────────────────────────────────────────────────
// Each page is its own chunk: the shell (nav, auth gate, offline sync) loads
// first and a page's code downloads when its route opens. Every page keeps a
// preload() for the idle prefetch in AuthenticatedApp. A chunk that can't load
// after a deploy rejects during render and reaches RouteErrorBoundary, which
// recovers on its own (see src/lib/staleClient.ts).
type PagePreload = { preload: () => Promise<unknown> };

/** lazy(), plus a preload() that starts the same import without rendering. */
function lazyPage<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
): LazyExoticComponent<ComponentType<P>> & PagePreload {
  return Object.assign(lazy(load), { preload: load });
}

const DashboardPage    = lazyPage(() => import("@/pages/DashboardPage"));
const ScoutMatchPage   = lazyPage(() => import("@/pages/ScoutMatchPage"));
const KanbanPage       = lazyPage(() => import("@/pages/KanbanPage"));
const MatchesPage      = lazyPage(() => import("@/pages/MatchesPage"));
const DataViewerPage   = lazyPage(() => import("@/pages/DataViewerPage"));
const FormBuilderPage  = lazyPage(() => import("@/pages/FormBuilderPage"));
const SettingsPage     = lazyPage(() => import("@/pages/SettingsPage"));
const QRCodesPage      = lazyPage(() => import("@/pages/QRCodesPage"));
const LoginPage        = lazyPage(() => import("@/pages/LoginPage"));
const ManageScoutsPage = lazyPage(() => import("@/pages/ManageScoutsPage"));
const SubmissionsPage  = lazyPage(() => import("@/pages/SubmissionsPage"));
const SchedulingPage   = lazyPage(() => import("@/pages/SchedulingPage"));
const MySchedulePage   = lazyPage(() => import("@/pages/MySchedulePage"));
const BettingPage      = lazyPage(() => import("@/pages/BettingPage"));
const GuestAccessPage  = lazyPage(() => import("@/pages/GuestAccessPage"));

/** Every route page, for the idle prefetch. */
const ALL_PAGES: readonly PagePreload[] = [
  DashboardPage, ScoutMatchPage, KanbanPage, MatchesPage, DataViewerPage,
  FormBuilderPage, SettingsPage, QRCodesPage, LoginPage, ManageScoutsPage,
  SubmissionsPage, SchedulingPage, MySchedulePage, BettingPage, GuestAccessPage,
];

/** Shown while a page chunk loads. Same spinner as the App() "loading" gate. */
function PageSpinner({ fullScreen = false }: { fullScreen?: boolean }) {
  return (
    <div className={fullScreen ? "min-h-screen bg-background flex items-center justify-center" : "flex justify-center py-16"}>
      <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
    </div>
  );
}

// The one nav order, shared by the desktop sidebar and the mobile bar (first
// MOBILE_PRIMARY_COUNT items are tabs, the rest go under "More"). `short` is
// the mobile label where the full one doesn't fit. Scheduling is here (not
// the admin-only list below) because non-admins can view everyone's
// assignments read-only; SchedulingPage itself gates editing on isAdminMode.
const BASE_NAV: NavEntry[] = [
  { to: "/",           label: "Dashboard",      icon: LayoutDashboard },
  { to: "/matches",    label: "Matches",        icon: CalendarDays    },
  { to: "/schedule",   label: "My Assignments", short: "Assignments", icon: CalendarDays },
  { to: "/scout",      label: "Scout Match",    short: "Scout",       icon: ClipboardList },
  { to: "/qrcodes",    label: "My QR Codes",    short: "QR Codes",    icon: QrCode },
  { to: "/betting",    label: "FalconBet",      icon: DollarSign      },
  { to: "/data",       label: "Data Viewer",    short: "Data",        icon: BarChart2 },
  { to: "/kanban",     label: "Picklist",       icon: Columns         },
  { to: "/scheduling", label: "Scheduling",     icon: CalendarDays    },
];
const MOBILE_PRIMARY_COUNT = 4;

/** Red "needs attention" dot, e.g. pending guest requests on Manage Scouts. */
function AlertDot({ className = "" }: { className?: string }) {
  return (
    <span
      aria-label="Needs attention"
      className={`h-2 w-2 rounded-full bg-red-500 ring-2 ring-card ${className}`}
    />
  );
}

function NavItem({ to, label, icon: Icon, alert }: NavEntry) {
  return (
    <NavLink
      to={to}
      end={to === "/"}
      className={({ isActive }) =>
        `flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors ${
          isActive
            ? "bg-primary text-primary-foreground font-medium"
            : "text-muted-foreground hover:text-foreground hover:bg-muted"
        }`
      }
    >
      <Icon className="h-4 w-4 shrink-0" />
      {label}
      {alert && <AlertDot className="ml-auto" />}
    </NavLink>
  );
}

type NavEntry = { to: string; label: string; short?: string; icon: React.ElementType; alert?: boolean };

function MobileBottomNav({ primary, more }: { primary: NavEntry[]; more: NavEntry[] }) {
  const [moreOpen, setMoreOpen] = useState(false);
  const location = useLocation();

  // Close the "More" sheet whenever the route changes
  useEffect(() => {
    setMoreOpen(false);
  }, [location.pathname]);

  return (
    <>
      {/* Backdrop */}
      {moreOpen && (
        <div
          className="md:hidden fixed inset-0 z-40 bg-black/40 backdrop-blur-sm"
          onClick={() => setMoreOpen(false)}
        />
      )}

      {/* More sheet — anchored at bottom-0, slides up over the tab bar */}
      <div
        className={`md:hidden fixed inset-x-0 bottom-0 z-50 bg-card border-t border-border rounded-t-2xl shadow-2xl transition-transform duration-300 ease-out ${
          moreOpen ? "-translate-y-16" : "translate-y-full pointer-events-none"
        }`}
      >
        <div className="flex items-center justify-between px-4 pt-3 pb-2 border-b border-border">
          <span className="text-sm font-semibold text-foreground">More</span>
          <button
            onClick={() => setMoreOpen(false)}
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="grid grid-cols-4 gap-1 p-3">
          {more.map(({ to, label, icon: Icon, alert }) => (
            <NavLink
              key={to}
              to={to}
              end={to === "/"}
              onClick={() => setMoreOpen(false)}
              className={({ isActive }) =>
                `flex flex-col items-center gap-1 py-2.5 px-1 rounded-xl text-[10px] font-medium transition-colors ${
                  isActive
                    ? "text-primary bg-primary/10"
                    : "text-muted-foreground hover:text-foreground hover:bg-muted"
                }`
              }
            >
              {({ isActive }) => (
                <>
                  <div className={`relative p-2 rounded-xl transition-colors ${isActive ? "bg-primary/10" : "bg-muted/60"}`}>
                    <Icon className="h-5 w-5" />
                    {alert && <AlertDot className="absolute right-1 top-1" />}
                  </div>
                  <span className="truncate w-full text-center">{label}</span>
                </>
              )}
            </NavLink>
          ))}
        </div>
      </div>

      {/* Tab bar */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-40 bg-card border-t border-border flex items-stretch h-16 safe-area-inset-bottom">
        {primary.map(({ to, label, icon: Icon }) => (
          <NavLink
            key={to}
            to={to}
            end={to === "/"}
            className={({ isActive }) =>
              `flex-1 flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors ${
                isActive
                  ? "text-primary"
                  : "text-muted-foreground"
              }`
            }
          >
            {({ isActive }) => (
              <>
                <div className={`p-1.5 rounded-xl transition-colors ${isActive ? "bg-primary/10" : ""}`}>
                  <Icon className="h-5 w-5" />
                </div>
                <span>{label}</span>
              </>
            )}
          </NavLink>
        ))}

        {/* More button */}
        <button
          onClick={() => setMoreOpen((o) => !o)}
          className={`flex-1 flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors ${
            moreOpen ? "text-primary" : "text-muted-foreground"
          }`}
        >
          <div className={`relative p-1.5 rounded-xl transition-colors ${moreOpen ? "bg-primary/10" : ""}`}>
            <MoreHorizontal className="h-5 w-5" />
            {more.some((m) => m.alert) && <AlertDot className="absolute right-0.5 top-0.5" />}
          </div>
          <span>More</span>
        </button>
      </nav>
    </>
  );
}

// Routes whose page manages its own scrolling (list/detail panes). Their
// wrapper is sized to the space left in <main>, so the page's inner
// overflow-y:auto boxes actually scroll. Without this, height:100% never
// resolved, the inner boxes grew to full content height, and their
// overscroll-behavior:contain swallowed wheel/touch scrolls meant for <main>.
// Only these routes turn <main> into a flex column; every other page keeps
// the original block layout untouched (a flex parent would make their own
// height:100% roots start resolving and clip them). Literal class strings —
// Tailwind can't see runtime-built names.
const FILL_ROUTES: Record<string, { main: string; page: string }> = {
  "/submissions": { main: "flex flex-col", page: "flex-1 min-h-[520px] flex flex-col" },
};
const DEFAULT_LAYOUT = { main: "", page: "min-h-full" };

function AuthenticatedApp() {
  const { theme, setTheme } = useTheme();
  const { signOut } = useAuthActions();
  const navigate = useNavigate();
  // Pages with their own inner scroll panes need a definite height; everything
  // else grows and scrolls <main>. See FILL_ROUTES.
  const layout = FILL_ROUTES[useLocation().pathname] ?? DEFAULT_LAYOUT;
  const adminEvent = useAdminEvent();
  const currentEvent = useCurrentEvent();
  const viewingOther = !!currentEvent && currentEvent.eventKey !== adminEvent?.eventKey;
  const setViewEvent = useUIStore((s) => s.setViewEvent);
  // A guest only gets the events an admin added them to. Until the event on
  // screen is one of those, the app is just Settings, where they pick one. The
  // server refuses the data either way — this replaces a wall of empty pages.
  const myEvents = useCached(useQuery(api.events.listEvents), "my_events");
  const locked = !!myEvents?.isGuest && !myEvents.events.some((e) => e.eventKey === currentEvent?.eventKey);
  const { totalPending, lastSyncedAt, markSynced } = useOfflineSync();
  // Offline copy of this event's assignments, schedule and forms (src/lib/eventPack.ts).
  useEventPackSync();
  // isOnline from useOfflineSync is navigator.onLine only, which reports
  // "online" on a venue network that can't reach Convex. Use the real
  // connection state for anything the scout reads as "my data is safe".
  const { status: backendStatus, backendConnected } = useBackendReachable();
  const isOnline = backendConnected;
  const { isAdminMode, setAdminMode } = useUIStore();
  // Guests waiting on approval → red dot on Manage Scouts (0 for non-admins).
  const guestsPending = (useQuery(api.guests.pendingCount, isAdminMode ? {} : "skip") ?? 0) > 0;

  // Build nav dynamically — admin-only items shown/hidden based on isAdminMode
  const NAV: NavEntry[] = [
    ...(locked ? [] : BASE_NAV),
    ...(isAdminMode && !locked
      ? [
          { to: "/scouts",      label: "Manage Scouts", short: "Scouts", icon: Users, alert: guestsPending },
          { to: "/submissions", label: "Submissions",   icon: Inbox },
          { to: "/builder",     label: "Form Builder",  icon: WrenchIcon },
        ]
      : []),
    { to: "/settings", label: "Settings", icon: Settings },
  ];

  // Mobile: same order as NAV — first few as tabs, the rest under "More".
  const mobileNav = NAV.map((n) => ({ ...n, label: n.short ?? n.label }));
  const BOTTOM_NAV_PRIMARY = locked ? [] : mobileNav.slice(0, MOBILE_PRIMARY_COUNT);
  const BOTTOM_NAV_MORE = locked ? mobileNav : mobileNav.slice(MOBILE_PRIMARY_COUNT);

  // Stamp the sync time only once the backend is genuinely connected — this
  // used to fire on navigator.onLine, so "Synced now" appeared even when no
  // query had ever resolved.
  useEffect(() => {
    if (backendConnected) markSynced();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backendConnected]);

  // The TBA key now lives only on the server; drop any copy an older build
  // left in this browser.
  useEffect(() => { purgeLegacyTbaKey(); }, []);

  // Route chunks are precached by the service worker in production, so offline
  // use does not depend on this. It still helps: the first visit to each page
  // skips the spinner, the dev runtime cache fills for offline testing, and
  // every chunk is fetched now, before a later deploy can replace it under a
  // device that stays open. Sequential and idle-time, so it never competes with
  // the page in use. Failures are ignored; navigation still loads on demand.
  useEffect(() => {
    let cancelled = false;
    async function preloadAll() {
      for (const page of ALL_PAGES) {
        if (cancelled) return;
        await page.preload().catch(() => {});
      }
    }
    const hasIdle = typeof window.requestIdleCallback === "function";
    const handle = hasIdle
      ? window.requestIdleCallback(() => void preloadAll(), { timeout: 5_000 })
      : window.setTimeout(() => void preloadAll(), 2_000);
    return () => {
      cancelled = true;
      if (hasIdle) window.cancelIdleCallback(handle);
      else window.clearTimeout(handle);
    };
  }, []);

  /** "just now" / "2 min ago" / "1 hr ago" */
  function formatAge(ts: number | null): string {
    if (ts === null) return "never";
    const secs = Math.floor((Date.now() - ts) / 1_000);
    if (secs < 30)  return "now";
    const mins = Math.floor(secs / 60);
    if (mins < 1)   return "just now";
    if (mins < 60)  return `${mins} min ago`;
    const hrs = Math.floor(mins / 60);
    return `${hrs} hr ago`;
  }

  async function handleSignOut() {
    // Admin Mode is persisted to localStorage, so without this the next
    // account signed in on this device (a guest, say) inherits the admin nav.
    // The server never trusted the toggle, but showing Form Builder / Manage
    // Scouts to a guest is misleading and invites errors.
    setAdminMode(false);
    setViewEvent(null); // likewise: the next account must start on the current event
    // The offline event pack and the submissions copy are per scout; the next
    // account must not see either. Best effort: a blocked IndexedDB (another
    // tab mid-upgrade) must not stop sign-out, and visiblePack already hides
    // other scouts' packs. So wait at most 1.5 s for each clear, then always sign out.
    // The submissions copy is cleared after signOut. Cleared before, a mounted
    // screen would re-download it while still signed in and write it back.
    // After, the auth gate unmounts every screen as Convex drops the token
    // (and offline there is no socket), so nothing re-downloads it.
    try {
      await withTimeout(clearAllPacks(), 1500);
    } finally {
      try {
        await signOut();
      } finally {
        await withTimeout(clearSubmissionCache(), 1500);
      }
    }
    navigate("/login");
  }


  return (
    <div className="flex h-screen bg-background overflow-hidden">
      {/* ── Desktop Sidebar ─────────────────────────────────────────────── */}
      <aside className="hidden md:flex w-56 shrink-0 flex-col border-r border-border bg-card">
        {/* Logo */}
        <div className="px-4 py-4 border-b border-border">
          <div className="flex items-center gap-2">
            <div className="h-7 w-7 rounded-md bg-primary flex items-center justify-center">
              <span className="text-primary-foreground font-black text-xs">FS</span>
            </div>
            <div>
              <p className="font-bold text-sm leading-none">FalconScout</p>
              <p className="text-[10px] text-muted-foreground">2.0</p>
            </div>
          </div>
          {currentEvent && (
            <p className="text-[11px] font-mono text-primary mt-2 truncate">{currentEvent.eventKey}</p>
          )}
        </div>

        {/* Nav */}
        <nav className="flex-1 p-2 space-y-1 overflow-y-auto">
          {NAV.map((n) => (
            <NavItem key={n.to} {...n} />
          ))}
        </nav>

        <Separator />

        {/* Footer */}
        <div className="p-2 space-y-1">
        {/* Sync status */}
          <div className="flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground">
            {backendStatus === "online" ? (
              <Wifi className="h-3.5 w-3.5 text-green-500" />
            ) : backendStatus === "connecting" ? (
              <Wifi className="h-3.5 w-3.5 text-amber-500" />
            ) : (
              <WifiOff className="h-3.5 w-3.5 text-yellow-500" />
            )}
            <div className="flex flex-col min-w-0">
              {totalPending > 0 ? (
                <span className="text-yellow-500 font-medium">{totalPending} pending sync</span>
              ) : (
                <span>
                  {backendStatus === "online"
                    ? "Online"
                    : backendStatus === "connecting"
                      ? "No connection to server"
                      : "Offline"}
                </span>
              )}
              <span className="text-[10px] opacity-60 truncate">Synced {formatAge(lastSyncedAt)}</span>
            </div>
          </div>
          <div className="flex items-center gap-1 px-1">
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            >
              {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 hover:bg-accent hover:text-accent-foreground h-8 w-8">
                <User className="h-4 w-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start">
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive gap-2"
                  onClick={handleSignOut}
                >
                  <LogOut className="h-4 w-4" />
                  Sign out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </aside>

      {/* ── Main content ────────────────────────────────────────────────── */}
      <main className={`flex-1 overflow-y-auto min-w-0 ${layout.main}`}>
        {/* Mobile top bar */}
        <div className="md:hidden sticky top-0 z-30 shrink-0 flex items-center justify-between px-4 py-2.5 bg-card border-b border-border">
          <div className="flex items-center gap-2">
            <div className="h-6 w-6 rounded bg-primary flex items-center justify-center">
              <span className="text-primary-foreground font-black text-[10px]">FS</span>
            </div>
            <span className="font-bold text-sm">FalconScout</span>
            {currentEvent && (
              <span className="text-[10px] font-mono text-primary bg-primary/10 px-1.5 py-0.5 rounded">
                {currentEvent.eventKey}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {/* Offline / sync status */}
            <div className="flex items-center gap-1">
              {backendStatus === "offline"
                ? <WifiOff className="h-3.5 w-3.5 text-amber-500" />
                : <Wifi className={`h-3.5 w-3.5 ${backendStatus === "online" ? "text-green-500" : "text-amber-500"}`} />
              }
              {totalPending > 0 && (
                <span className="text-[9px] font-bold bg-amber-500 text-white rounded-full px-1">{totalPending}</span>
              )}
            </div>
            <span className="text-[9px] text-muted-foreground hidden xs:inline">{formatAge(lastSyncedAt)}</span>
            <Button variant="ghost" size="icon" className="h-8 w-8"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
              {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>
            <Button variant="ghost" size="icon" className="h-8 w-8" onClick={handleSignOut}>
              <LogOut className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Offline banner — shown below top bar when disconnected */}
        {!isOnline && (
          <div className="sticky top-[49px] md:top-0 z-20 shrink-0 flex items-center gap-2 px-4 py-1.5 bg-amber-500/10 border-b border-amber-500/30 text-amber-600 dark:text-amber-400 text-xs font-medium">
            <CloudOff className="h-3.5 w-3.5 shrink-0" />
            <span>
              {backendStatus === "offline"
                ? "You're offline — changes are saved locally and will sync when you reconnect."
                : "Can't reach the server — changes are saved locally and will sync once the connection comes back."}
            </span>
            {lastSyncedAt && (
              <span className="ml-auto shrink-0 opacity-70">Last synced {formatAge(lastSyncedAt)}</span>
            )}
          </div>
        )}

        {/* Pending sync banner when there are queued ops (online but not yet flushed) */}
        {isOnline && totalPending > 0 && (
          <div className="sticky top-[49px] md:top-0 z-20 shrink-0 flex items-center gap-2 px-4 py-1.5 bg-primary/5 border-b border-primary/20 text-primary text-xs font-medium">
            <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin" />
            <span>Syncing {totalPending} pending change{totalPending !== 1 ? "s" : ""}…</span>
          </div>
        )}

        {/* Viewing another event — a local choice, so say so on every page */}
        {viewingOther && !locked && (
          <div className="shrink-0 flex items-center gap-2 px-4 py-1.5 bg-primary/10 border-b border-primary/20 text-xs font-medium">
            <span className="min-w-0">
              Viewing <span className="font-mono text-primary">{currentEvent.eventKey}</span> on this device only.
              {adminEvent && <> Scouting, assignments and FalconBet stay on <span className="font-mono">{adminEvent.eventKey}</span>.</>}
            </span>
            <button
              className="ml-auto shrink-0 rounded-md px-2 py-1 text-primary hover:bg-primary/10"
              onClick={() => setViewEvent(null)}
            >
              Back to current
            </button>
          </div>
        )}

        {/* Page content. Suspense sits inside the layout, so the nav stays up while a page loads. */}
        <div className={`p-4 md:p-6 pb-24 md:pb-6 ${layout.page}`}>
          <Suspense fallback={<PageSpinner />}>
          {locked ? <SettingsPage /> : (
          <Routes>
            <Route path="/"           element={<DashboardPage />} />
            <Route path="/matches"    element={<MatchesPage />} />
            <Route path="/data"       element={<DataViewerPage />} />
            <Route path="/scout"      element={<ScoutMatchPage />} />
            <Route path="/schedule"   element={<MySchedulePage />} />
            <Route path="/betting"    element={<BettingPage />} />
            <Route path="/qrcodes"    element={<QRCodesPage />} />
            <Route path="/scanner"    element={<Navigate to="/qrcodes?scan=1" replace />} />
            <Route path="/kanban"     element={<KanbanPage />} />
            <Route path="/builder"    element={<FormBuilderPage />} />
            <Route path="/scouts"     element={<ManageScoutsPage />} />
            <Route path="/submissions" element={<SubmissionsPage />} />
            <Route path="/scheduling" element={<SchedulingPage />} />
            <Route path="/settings"   element={<SettingsPage />} />
            <Route path="/login"      element={<LoginPage />} />
            {/* Anything else rendered a blank content pane. A stale PWA shortcut
                or a mistyped URL should say so, not look like a broken app. */}
            <Route path="*"           element={<NotFound />} />
          </Routes>
          )}
          </Suspense>
        </div>
      </main>

      {/* ── Mobile Bottom Tab Bar ────────────────────────────────────────── */}
      {!locked && (
        <MobileBottomNav
          primary={BOTTOM_NAV_PRIMARY}
          more={BOTTOM_NAV_MORE}
        />
      )}
    </div>
  );
}


// ─── Offline auth helpers ─────────────────────────────────────────────────────
// A scout at a competition is regularly on a network that is "connected" but
// useless: venue wifi with no uplink, a captive portal, saturated LTE. In that
// state navigator.onLine still reports true, Convex's WebSocket never finishes
// its handshake, and useConvexAuth / useQuery stay pending forever — so the app
// hangs on a spinner even though the service worker already has every asset.
//
// We therefore keep two independent escape hatches into the cached session:
//   1. The browser reports offline → trust the cache outright.
//   2. The browser reports online but Convex never answered within
//      BACKEND_TIMEOUT_MS → trust the cache too, but only while auth is
//      genuinely unresolved; an explicit "signed out" from Convex still wins.
//
// Both require a stored JWT *and* a cached viewer, i.e. this device really did
// complete a sign-in at some point.

const CONVEX_URL       = (import.meta.env.VITE_CONVEX_URL ?? "") as string;
const _escapedNs       = CONVEX_URL.replace(/[^a-zA-Z0-9]/g, "");
const _JWT_KEY         = `__convexAuthJWT_${_escapedNs}`;
const VIEWER_CACHE_KEY = "falconscout_viewer_cache";

/** How long to wait for Convex before assuming the backend is unreachable. */
const BACKEND_TIMEOUT_MS = 4_000;

function hasStoredJwt(): boolean {
  try { return !!localStorage.getItem(_JWT_KEY); } catch { return false; }
}

function getCachedViewer(): Record<string, unknown> | null {
  try {
    const raw = localStorage.getItem(VIEWER_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function setCachedViewer(v: Record<string, unknown>): void {
  try { localStorage.setItem(VIEWER_CACHE_KEY, JSON.stringify(v)); } catch {}
}

/** navigator.onLine, but reactive — re-renders when connectivity flips. */
function useOnlineStatus(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const goOnline  = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener("online",  goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online",  goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);
  return online;
}

/** Becomes true `ms` after mount — used to spot a backend that never replies. */
function useElapsed(ms: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setElapsed(true), ms);
    return () => clearTimeout(t);
  }, [ms]);
  return elapsed;
}

/** Rendered for any unknown path inside the authenticated shell. */
function NotFound() {
  return (
    <div className="flex flex-col items-center justify-center text-center py-24 gap-3">
      <p className="text-5xl font-black text-muted-foreground/40 font-mono">404</p>
      <h2 className="text-lg font-semibold">Page not found</h2>
      <p className="text-sm text-muted-foreground max-w-sm">
        That link doesn't point anywhere in FalconScout. It may be an old
        shortcut from a previous version of the app.
      </p>
      <Link
        to="/"
        className="mt-2 inline-flex items-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 transition-opacity"
      >
        Back to Dashboard
      </Link>
    </div>
  );
}

export default function App() {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const viewer = useQuery(api.users.viewer);
  const access = useQuery(api.guests.myAccess);
  const hasAccess = access?.status === "team" || access?.status === "approved";
  const online = useOnlineStatus();
  const backendTimedOut = useElapsed(BACKEND_TIMEOUT_MS);
  const reactivateSelf = useMutation(api.users.reactivateSelf);

  // Persist the viewer to localStorage whenever it arrives from Convex. Only
  // for accounts with access: the cached viewer is what unlocks the offline
  // escape hatches, and a pending guest must not get them.
  useEffect(() => {
    if (viewer && hasAccess) setCachedViewer(viewer as Record<string, unknown>);
  }, [viewer, hasAccess]);

  // If an admin soft-deleted this account while they were away, signing
  // back in restores them everywhere — fire once per fresh authenticated
  // session. A no-op for everyone who was never deactivated. Not gated on
  // access: a deactivated pending guest signing back in should reappear in
  // the admin's guest panel.
  useEffect(() => {
    if (isAuthenticated) reactivateSelf({}).catch(() => {});
  }, [isAuthenticated, reactivateSelf]);

  // Read the cached session once per mount rather than on every render.
  const offlineReady = useMemo(
    () => hasStoredJwt() && getCachedViewer() !== null,
    [],
  );

  const gate = resolveAuthGate({
    online,
    offlineReady,
    isLoading,
    isAuthenticated,
    backendTimedOut,
    viewer,
    access: access as { status: AccessStatus } | null | undefined,
  });

  switch (gate) {
    case "cached":
      // Offline, or the backend never answered — render from the cached
      // session so a scout is never locked out mid-event.
      return <AuthenticatedApp />;

    case "loading":
      return (
        <div className="min-h-screen bg-background flex flex-col items-center justify-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent"></div>
          <p className="text-sm text-muted-foreground font-medium animate-pulse">
            {isLoading ? "Verifying session..." : "Loading user..."}
          </p>
        </div>
      );

    case "login":
      return (
        <div className="min-h-screen bg-background">
          <Suspense fallback={<PageSpinner fullScreen />}>
            <Routes>
              <Route path="*" element={<LoginPage />} />
            </Routes>
          </Suspense>
        </div>
      );

    case "guest":
      // Signed in, but not a team account and not yet approved. The server
      // refuses all team data to them regardless (requireUser) — this just
      // shows the apply/waiting screen instead of an app full of errors.
      return (
        <Suspense fallback={<PageSpinner fullScreen />}>
          <GuestAccessPage
            status={access!.status as "none" | "pending" | "denied"}
            email={(viewer as { email?: string } | null)?.email}
          />
        </Suspense>
      );

    case "app":
      return <AuthenticatedApp />;
  }
}
