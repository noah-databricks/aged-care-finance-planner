import { createBrowserRouter, NavLink, Outlet, RouterProvider, useLocation } from 'react-router';
import { useEffect, useState } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, TooltipProvider } from '@databricks/appkit-ui/react';
import { FileText, Inbox as InboxIcon, Sheet } from 'lucide-react';
import { api, PlanProvider, usePlan } from '@/lib/plan';
import { cn } from '@/lib/utils';
import { PackPage } from '@/pages/Pack';
import { InboxPage } from '@/pages/Inbox';
import { WorkbookPage } from '@/workbook/WorkbookPage';

const TABS = [
  { to: '/', label: 'Workbook', icon: Sheet },
  { to: '/pack', label: 'Pack', icon: FileText },
  { to: '/inbox', label: 'Inbox', icon: InboxIcon },
] as const;

function Tabs({ badge }: { badge: number }) {
  return (
    <nav aria-label="Sections" className="flex items-center gap-0.5 rounded-lg bg-muted p-[3px] shadow-[inset_0_0_0_1px_var(--border)]">
      {TABS.map(({ to, label, icon: Icon }) => (
        <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => cn(
          'flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150',
          isActive ? 'bg-card text-foreground shadow-[0_1px_2px_oklch(0.2_0.01_70/0.08),0_0_0_1px_var(--border)]' : 'text-muted-foreground hover:bg-card/60 hover:text-foreground')}>
          {({ isActive }) => (
            <>
              <Icon className={cn('size-[15px]', isActive ? 'text-primary' : 'opacity-75')} strokeWidth={1.75} />
              {label}
              {to === '/inbox' && badge > 0 && <span className="num ml-0.5 min-w-[18px] rounded-full bg-primary px-1.5 text-center text-[11px] font-semibold leading-[18px] text-primary-foreground">{badge}</span>}
            </>
          )}
        </NavLink>
      ))}
    </nav>
  );
}

/** "first.last@example.com" -> "First Last" */
const displayName = (email: string) => email.split('@')[0].split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

function TopBar() {
  const { boot, scope, setScope, me } = usePlan();
  const [open, setOpen] = useState(0);
  useEffect(() => {
    const load = () => api<{ status: string; severity: string }[]>('/api/inbox').then((c) => setOpen(c.filter((x) => x.status === 'open' && x.severity === 'decision').length)).catch(() => {});
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, []);
  const name = me ? displayName(me) : '';
  return (
    <header className="sticky top-0 z-30 border-b border-border bg-card/95 backdrop-blur">
      <div className="flex h-14 items-center gap-6 pl-5 pr-4">
        <div className="flex shrink-0 items-center gap-3 text-primary">
          <span className="text-[14px] font-semibold tracking-tight">Ridgeline Care</span>
          <span className="h-4 w-px bg-border" />
          <span className="text-[13px] font-semibold text-foreground">Finance</span>
        </div>
        <Tabs badge={open} />
        <div className="ml-auto flex items-center gap-4">
          <Select value={scope} onValueChange={setScope}>
            <SelectTrigger className="h-8 w-[170px] bg-card text-[13px]" aria-label="Home"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">All homes</SelectItem>
              {boot.residences.map((r) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <span className="h-5 w-px bg-border" />
          <div className="flex items-center gap-2.5" title={me}>
            <span className="text-[13px] font-medium text-foreground">{name}</span>
            <span aria-hidden className="flex size-8 items-center justify-center rounded-full bg-[linear-gradient(145deg,oklch(0.52_0.08_250),oklch(0.36_0.07_255))] text-[13px] font-semibold text-white shadow-[inset_0_1px_0_oklch(1_0_0/0.25),0_1px_2px_oklch(0.2_0.02_70/0.25)]">{(name || '?')[0]}</span>
          </div>
        </div>
      </div>
    </header>
  );
}

function Layout() {
  const onWorkbook = useLocation().pathname === '/';
  return (
    <TooltipProvider delayDuration={200}>
      <div className="h-full">
        <TopBar />
        {/* The workbook stays mounted on every page (the assistant acts on it); other pages sit over it.
            The assistant renders into the slot on the right, so it persists across pages. */}
        <div className="fixed inset-x-0 bottom-0 top-14 flex">
          <div className="relative min-w-0 flex-1">
            <div className={cn('absolute inset-0', !onWorkbook && 'invisible pointer-events-none')} aria-hidden={!onWorkbook}><WorkbookPage /></div>
            {!onWorkbook && (
              <main className="absolute inset-0 overflow-y-auto bg-background">
                <div className="mx-auto max-w-[1440px] px-6 py-6"><Outlet /></div>
              </main>
            )}
          </div>
          <div id="agent-slot" className="flex shrink-0" />
        </div>
      </div>
    </TooltipProvider>
  );
}

const router = createBrowserRouter([
  {
    element: <PlanProvider><Layout /></PlanProvider>,
    children: [
      { path: '/', element: null },
      { path: '/pack', element: <PackPage /> },
      { path: '/inbox', element: <InboxPage /> },
    ],
  },
]);

export default function App() {
  return <RouterProvider router={router} />;
}
