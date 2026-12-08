import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function PageHeader({ title, meta, actions }: { title: ReactNode; meta?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 pb-5">
      <div className="min-w-0">
        <h1 className="text-[22px] font-semibold tracking-[-0.01em] text-foreground">{title}</h1>
        {meta && <div className="mt-1 text-[13px] text-muted-foreground">{meta}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange, size = 'md' }: { value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void; size?: 'sm' | 'md' }) {
  return (
    <div role="radiogroup" className={cn('inline-flex rounded-md border border-input bg-card p-0.5', size === 'sm' ? 'text-xs' : 'text-[13px]')}>
      {options.map((o) => (
        <button key={o.value} role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)}
          className={cn('rounded-[5px] px-2.5 font-medium transition-colors', size === 'sm' ? 'h-6' : 'h-7',
            value === o.value ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground')}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Panel({ title, meta, action, children, className, bodyClassName }: { title?: ReactNode; meta?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; bodyClassName?: string }) {
  return (
    <section className={cn('rounded-lg border border-border bg-card', className)}>
      {(title || action) && (
        <header className="flex items-start justify-between gap-4 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h2 className="text-[13px] font-semibold text-foreground">{title}</h2>
            {meta && <p className="mt-0.5 text-xs text-muted-foreground">{meta}</p>}
          </div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </header>
      )}
      <div className={cn('p-4', bodyClassName)}>{children}</div>
    </section>
  );
}

/** Headline number: label, value, one comparison line. No chips, no sparkline. */
export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'bad' | 'good' | null }) {
  return (
    <div className="min-w-0">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="num mt-1 text-[26px] font-semibold leading-none tracking-[-0.02em] text-foreground">{value}</div>
      {sub && <div className={cn('num mt-2 text-xs', tone === 'bad' ? 'text-destructive' : 'text-muted-foreground')}>{sub}</div>}
    </div>
  );
}

/** A variance figure: plain text, coloured only when adverse beyond the threshold. */
export function Var({ value, text, adverse, className }: { value: number; text: string; adverse: boolean; className?: string }) {
  return <span className={cn('num', adverse ? 'text-destructive' : value === 0 ? 'text-muted-foreground' : 'text-foreground', className)}>{text}</span>;
}

/** Inline numeric editor that looks like plain text until focused. Enter/Tab commits, Esc cancels. */
export function EditableNumber({ value, display, onCommit, className, title, disabled, step }: {
  value: number; display: string; onCommit: (v: number) => void; className?: string; title?: string; disabled?: boolean; step?: number;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (editing) ref.current?.select(); }, [editing]);
  if (disabled) return <span className={cn('num', className)}>{display}</span>;
  const commit = () => {
    setEditing(false);
    const v = Number(text.replace(/[^0-9.+-]/g, ''));
    if (text.trim() !== '' && Number.isFinite(v) && Math.abs(v - value) > 1e-9) onCommit(v);
  };
  return (
    <span className={cn('cell-edit num inline-block w-full px-1.5 py-0.5 text-right', className)} title={title}
      onClick={() => { if (!editing) { setText(String(Math.round(value * 100) / 100)); setEditing(true); } }}>
      {editing ? (
        <input ref={ref} className="cell-input" value={text} inputMode="decimal" step={step}
          onChange={(e) => setText(e.target.value)} onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } if (e.key === 'Escape') { setEditing(false); } }} />
      ) : display}
    </span>
  );
}

export function Dot({ className }: { className?: string }) {
  return <span className={cn('inline-block size-1.5 shrink-0 rounded-full bg-primary', className)} />;
}

export function InlineNote({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'bad' | 'warn' | 'good' }) {
  return (
    <div className={cn('flex items-start gap-2 text-xs',
      tone === 'bad' ? 'text-destructive' : tone === 'good' ? 'text-success' : 'text-muted-foreground')}>
      {children}
    </div>
  );
}
