import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { Icon, type IconName } from "./Icons";
import { fmtBiz, fmtDate, fromBizInput, initials, type Tone } from "../lib/format";
import { OFFLINE_MESSAGE } from "../lib/api";

// ---------------- Buttons ----------------
type BtnVariant = "primary" | "secondary" | "soft" | "quiet" | "danger";

export function Button({
  variant = "secondary",
  size,
  icon,
  loading,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: "sm"; icon?: IconName; loading?: boolean }) {
  return (
    <button
      type="button"
      {...rest}
      className={`btn btn-${variant} ${size === "sm" ? "btn-sm" : ""} ${className}`}
      // After the spread, so a caller's disabled={false} can't re-enable a busy button (double submits)
      disabled={!!loading || !!rest.disabled}
      aria-busy={loading || undefined}
    >
      {loading ? <span className="spin" /> : icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}

export function LinkButton({ to, variant = "secondary", size, icon, children }: { to: string; variant?: BtnVariant; size?: "sm"; icon?: IconName; children: ReactNode }) {
  return (
    <Link to={to} className={`btn btn-${variant} ${size === "sm" ? "btn-sm" : ""}`}>
      {icon && <Icon name={icon} />}
      {children}
    </Link>
  );
}

export function IconButton({ icon, label, danger, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string; danger?: boolean }) {
  return (
    <span className="tip">
      <button type="button" className={`btn btn-icon ${danger ? "danger" : ""}`} aria-label={label} {...rest}>
        <Icon name={icon} />
      </button>
      <span className="bubble">{label}</span>
    </span>
  );
}

// ---------------- Row menu (⋯) ----------------
export interface MenuItem {
  label: string;
  icon?: IconName;
  onSelect: () => void;
  disabled?: boolean;
  /** Shown under the label: e.g. why it can't be used right now (a disabled item's tooltip can't be reached by touch). */
  hint?: string;
  danger?: boolean;
}

/**
 * A ⋯ button that opens a short list of actions. The list is drawn over the page (not inside the table), so a
 * scrolling table can't cut it off. Arrow keys move through it, Escape or a click elsewhere closes it.
 */
export function RowMenu({ label, items, busy }: { label: string; items: MenuItem[]; busy?: boolean }) {
  const [open, setOpen] = useState(false);
  /** Where the list goes; null until it's been measured (it's drawn hidden until then, so it never flashes elsewhere). */
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const close = (focusBack = true) => {
    setOpen(false);
    setPos(null);
    if (focusBack) btn.current?.focus();
  };

  // Placed from the list's real size, before it's painted: under the button, or above it when there's more room
  // there, and always kept on screen (a long list scrolls inside itself; its height is capped in app.css).
  useLayoutEffect(() => {
    if (!open) return;
    const r = btn.current?.getBoundingClientRect();
    const el = list.current;
    if (!r || !el) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = el.offsetWidth || 260;
    const h = el.offsetHeight;
    const left = Math.max(8, Math.min(r.right - width, vw - width - 8));
    const below = vh - r.bottom - 6 - 8;
    const above = r.top - 6 - 8;
    const up = h > below && above > below;
    const top = Math.max(8, Math.min(up ? r.top - 6 - h : r.bottom + 6, vh - h - 8));
    setPos({ top, left });
  }, [open]);

  // Focus goes to the first usable item once the list is placed (and visible).
  const placed = open && pos !== null;
  useEffect(() => {
    if (!placed) return;
    const first = list.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? list.current?.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus();
  }, [placed]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!list.current?.contains(t) && !btn.current?.contains(t)) close(false);
    };
    // Scrolling the page or the table would leave the list floating away from its button.
    const onMove = (e: Event) => {
      if (list.current && e.target instanceof Node && list.current.contains(e.target)) return;
      close(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open]);

  const onKey = (e: ReactKeyboardEvent) => {
    const els = Array.from(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const i = els.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => els[(n + els.length) % els.length]?.focus();
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      go(i + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      go(i - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      go(0);
    } else if (e.key === "End") {
      e.preventDefault();
      go(els.length - 1);
    } else if (e.key === "Tab") {
      // The list sits at the end of the page, so the browser's Tab would leave the page: back to the ⋯ button instead.
      e.preventDefault();
      close(true);
    }
  };

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`btn btn-icon row-menu-btn${open ? " on" : ""}`}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        // Busy (e.g. after "Mark done"): not the native disabled, which would drop keyboard focus to the page and stop a
        // dialog giving focus back here. It stays focusable and just doesn't open meanwhile.
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        onClick={() => {
          if (busy) return;
          if (open) close(false);
          else setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open && !busy) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {busy ? <span className="spin" aria-hidden /> : <Icon name="more" />}
      </button>
      {open &&
        createPortal(
          <div
            ref={list}
            id={menuId}
            role="menu"
            aria-label={label}
            className="row-menu"
            style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" }}
            onKeyDown={onKey}
          >
            {items.map((it) => (
              <button
                key={it.label}
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-disabled={it.disabled || undefined}
                className={`row-menu-item${it.danger ? " danger" : ""}`}
                onClick={() => {
                  if (it.disabled) return;
                  close();
                  it.onSelect();
                }}
              >
                {it.icon && <Icon name={it.icon} />}
                <span>
                  <span className="row-menu-label">{it.label}</span>
                  {it.hint && <span className="row-menu-hint">{it.hint}</span>}
                </span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

// ---------------- Fields ----------------
interface FieldProps {
  label: ReactNode;
  optional?: boolean;
  hint?: ReactNode;
  error?: string | null;
  className?: string;
}

function FieldShell({ label, optional, hint, error, className = "", children, hintId }: FieldProps & { children: ReactNode; hintId?: string }) {
  return (
    <label className={`field ${error ? "error" : ""} ${className}`}>
      <span className="lab">
        {label} {optional && <em>(optional)</em>}
      </span>
      {children}
      {(error || hint) && (
        <span className="hint" id={hintId}>
          {error || hint}
        </span>
      )}
    </label>
  );
}

/** aria-invalid / aria-describedby for a control, so the error (or hint) is announced with the field. */
function useFieldAria(error: string | null | undefined, hint: ReactNode, describedBy?: string) {
  const hintId = useId();
  const has = !!(error || hint);
  const ids = [describedBy, has ? hintId : undefined].filter(Boolean).join(" ");
  return { hintId, aria: { "aria-invalid": error ? true : undefined, "aria-describedby": ids || undefined } };
}

export function TextField({ label, optional, hint, error, className, ...rest }: FieldProps & InputHTMLAttributes<HTMLInputElement>) {
  const [shown, setShown] = useState(false);
  const { hintId, aria } = useFieldAria(error, hint, rest["aria-describedby"]);
  if (rest.type === "password") {
    // Password fields get a show/hide eye button
    return (
      <FieldShell {...{ label, optional, hint, error, className, hintId }}>
        <span className="pw-wrap">
          <input className="input" {...rest} {...aria} type={shown ? "text" : "password"} />
          <button
            type="button"
            className="pw-eye"
            aria-label={shown ? "Hide password" : "Show password"}
            aria-pressed={shown}
            title={shown ? "Hide password" : "Show password"}
            onClick={(e) => {
              e.preventDefault();
              setShown((s) => !s);
            }}
          >
            <Icon name={shown ? "eye-off" : "eye"} />
          </button>
        </span>
      </FieldShell>
    );
  }
  // Date boxes show the computer's own format (e.g. 12/10/2026): the chosen date is repeated under it in the app's
  // style, so it reads like every other date on screen. (Date-and-time boxes are Philippine time across the app.)
  const v = typeof rest.value === "string" ? rest.value : "";
  const readout =
    rest.type === "datetime-local" && v && fromBizInput(v) ? fmtBiz(fromBizInput(v)) : rest.type === "date" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? fmtDate(v) : null;
  return (
    <FieldShell {...{ label, optional, hint, error, className, hintId }}>
      <input className="input" {...rest} {...aria} />
      {readout && (
        <span className="field-readout" aria-hidden="true">
          {readout}
        </span>
      )}
    </FieldShell>
  );
}

export function TextArea({ label, optional, hint, error, className, ...rest }: FieldProps & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const { hintId, aria } = useFieldAria(error, hint, rest["aria-describedby"]);
  return (
    <FieldShell {...{ label, optional, hint, error, className, hintId }}>
      <textarea className="textarea" {...rest} {...aria} />
    </FieldShell>
  );
}

export function SelectField({
  label,
  optional,
  hint,
  error,
  className,
  options,
  ...rest
}: FieldProps & SelectHTMLAttributes<HTMLSelectElement> & { options: { value: string | number; label: string }[] }) {
  const { hintId, aria } = useFieldAria(error, hint, rest["aria-describedby"]);
  return (
    <FieldShell {...{ label, optional, hint, error, className, hintId }}>
      <select className="select" {...rest} {...aria}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </FieldShell>
  );
}

export function SearchInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="with-icon">
      <Icon name="search" />
      <input className="input" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
    </div>
  );
}

export function Check({ label, checked, onChange, type = "checkbox", name, disabled }: { label: ReactNode; checked: boolean; onChange: (v: boolean) => void; type?: "checkbox" | "radio"; name?: string; disabled?: boolean }) {
  return (
    <label className="check">
      <input type={type} name={name} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /> <span>{label}</span>
    </label>
  );
}

export function Switch({ label, checked, onChange, disabled }: { label: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="switch">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /> {label}
    </label>
  );
}

export function Seg<T extends string>({
  value,
  onChange,
  options,
  label,
  grid,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string; n?: number }[];
  label: string;
  grid?: boolean;
}) {
  return (
    <div className={`seg ${grid ? "seg-grid" : ""}`} role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={value === o.value} onClick={() => onChange(o.value)}>
          {o.label}
          {o.n !== undefined && <span className="n">{o.n}</span>}
        </button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({
  value,
  onChange,
  tabs,
  filter,
  idBase,
  manual,
}: {
  /** null: none of the tabs is selected (the list shows something none of them stands for, e.g. a custom filter). */
  value: T | null;
  onChange: (v: T) => void;
  tabs: { value: T; label: string; n?: number }[];
  /** Set when the "tabs" only filter one list (no separate panels): they're then a group of pressed/unpressed
   *  buttons, since role="tab" promises tab panels that aren't there. The value is the group's accessible name. */
  filter?: string;
  /** Ties the tabs to their panel: the content below is marked with tabPanel(idBase, value), so screen readers know
   *  which tab it belongs to. */
  idBase?: string;
  /** Arrow keys only move focus; Enter or Space opens the tab (for tabs that can ask "Leave without saving?"). */
  manual?: boolean;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  // The selected tab is scrolled into view in a row too long for the screen (phones), so you can see where you are.
  useEffect(() => {
    const box = listRef.current;
    const el = box?.querySelector<HTMLElement>('[aria-selected="true"], [aria-pressed="true"]');
    if (!box || !el || box.scrollWidth <= box.clientWidth) return;
    // Sideways only (never scrolls the page up or down).
    const b = box.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.left < b.left) box.scrollLeft -= b.left - r.left + 16;
    else if (r.right > b.right) box.scrollLeft += r.right - b.right + 28;
  }, [value]);
  // A row longer than the screen fades out at the side(s) with more tabs, so people know to swipe for them.
  const [more, setMore] = useState({ left: false, right: false });
  useEffect(() => {
    const box = listRef.current;
    if (!box) return;
    const check = () => {
      const left = box.scrollLeft > 2;
      const right = box.scrollLeft + box.clientWidth < box.scrollWidth - 2;
      setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
    };
    check();
    box.addEventListener("scroll", check, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    ro?.observe(box);
    return () => {
      box.removeEventListener("scroll", check);
      ro?.disconnect();
    };
  }, [tabs.length]);
  const moreCls = `${more.left ? " more-left" : ""}${more.right ? " more-right" : ""}`;
  const autoId = useId();
  const baseId = idBase ?? autoId;
  const current = value === null ? null : tabs.some((t) => t.value === value) ? value : tabs[0]?.value;
  // With nothing selected, the first tab is still where Tab lands.
  const focusable = current ?? tabs[0]?.value;
  if (filter)
    return (
      <div className={`tabs${moreCls}`} role="group" aria-label={filter} ref={listRef}>
        {tabs.map((t) => (
          <button key={t.value} type="button" aria-pressed={current === t.value} onClick={() => onChange(t.value)}>
            {t.label}
            {t.n !== undefined && (
            <span className="n">
              <span className="sr-only">, </span>
              {t.n}
            </span>
          )}
          </button>
        ))}
      </div>
    );
  // Arrow keys move between tabs (and select them); Home/End jump to the ends. Only the selected tab is in the Tab order.
  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    // With no tab selected, the arrows start from the first one (as Tab does).
    // From the tab that has focus (with manual tabs it may not be the selected one), else the selected one.
    const btns = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
    const focused = btns.indexOf(document.activeElement as HTMLButtonElement);
    const i = focused >= 0 ? focused : Math.max(0, tabs.findIndex((t) => t.value === current));
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (i + 1) % tabs.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (next < 0 || !tabs[next]) return;
    e.preventDefault();
    if (!manual) onChange(tabs[next].value);
    listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }
  return (
    <div className={`tabs${moreCls}`} role="tablist" ref={listRef} onKeyDown={onKeyDown}>
      {tabs.map((t) => (
        <button
          key={t.value}
          id={`${baseId}-tab-${t.value}`}
          role="tab"
          type="button"
          aria-selected={current === t.value}
          aria-controls={idBase && current !== null ? `${idBase}-panel` : undefined}
          tabIndex={focusable === t.value ? 0 : -1}
          onClick={() => onChange(t.value)}
        >
          {t.label}
          {t.n !== undefined && (
            <span className="n">
              <span className="sr-only">, </span>
              {t.n}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/** The props for the content under a <Tabs idBase=…>: the panel of the selected tab. */
export const tabPanel = (idBase: string, value: string) => ({
  role: "tabpanel" as const,
  id: `${idBase}-panel`,
  "aria-labelledby": `${idBase}-tab-${value}`,
  tabIndex: 0,
});

// ---------------- Tags ----------------
export function Tag({ tone = "mute", dot, children, title }: { tone?: Tone; dot?: boolean; children: ReactNode; title?: string }) {
  return (
    <span className={`tag tag-${tone}`} title={title}>
      {dot && <span className="dot" />}
      {children}
    </span>
  );
}

export function StatusTag({ map, value }: { map: Record<string, { label: string; tone: Tone; icon?: IconName }>; value: string }) {
  const s: { label: string; tone: Tone; icon?: IconName } = map[value] ?? { label: value, tone: "mute" };
  return (
    <Tag tone={s.tone} dot={!s.icon}>
      {s.icon && <Icon name={s.icon} className="tag-ico" />}
      {s.label}
    </Tag>
  );
}

// ---------------- Cards ----------------
export function Ring({ pct }: { pct: number }) {
  const c = 2 * Math.PI * 17;
  const p = Math.max(0, Math.min(100, pct));
  return (
    <svg className="ring" viewBox="0 0 44 44" role="img" aria-label={`${Math.round(p)}%`}>
      <circle cx="22" cy="22" r="17" fill="none" stroke="var(--mint-2)" strokeWidth="5" />
      <circle cx="22" cy="22" r="17" fill="none" stroke="var(--primary)" strokeWidth="5" strokeLinecap="round" strokeDasharray={`${(p / 100) * c} ${c}`} transform="rotate(-90 22 22)" />
      <text x="22" y="25.5" textAnchor="middle" fontSize="10" fontWeight="600" fill="var(--ink)" fontFamily="Poppins">
        {Math.round(p)}%
      </text>
    </svg>
  );
}

export function KpiCard({
  title,
  sub,
  value,
  ring,
  bar,
  behind,
  note,
  tag,
  strong,
  to,
}: {
  title: string;
  sub?: string;
  value: ReactNode;
  ring?: number;
  bar?: number;
  behind?: boolean;
  note?: ReactNode;
  tag?: ReactNode;
  strong?: boolean;
  to?: string;
}) {
  const body = (
    <>
      <div className="kpi">
        <div>
          <h3>{title}</h3>
          {sub && <p>{sub}</p>}
        </div>
        {ring !== undefined && <Ring pct={ring} />}
      </div>
      <div className="big">{value}</div>
      {bar !== undefined && (
        <div className={`bar ${behind ? "behind" : ""}`}>
          <i style={{ width: `${Math.max(0, Math.min(100, bar))}%` }} />
        </div>
      )}
      {tag && <div style={{ marginTop: 10 }}>{tag}</div>}
      {note && <p className="note">{note}</p>}
    </>
  );
  // "strong" marks the main number by its colour, not with an outline (an outline read as "selected").
  const cls = `card soft ${strong ? "kpi-strong" : ""} ${to ? "clickable" : ""}`;
  return to ? (
    <Link to={to} className={cls} style={{ textDecoration: "none", color: "inherit", display: "block" }}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/** Overview card with a soft colour wash, frosted icon, big number and label. */
export function GlowCard({
  tone,
  icon,
  value,
  title,
  sub,
  note,
  tag,
  to,
}: {
  tone: "blue" | "green" | "yellow" | "red";
  icon: IconName;
  value: ReactNode;
  title: string;
  sub?: string;
  note?: ReactNode;
  tag?: ReactNode;
  to?: string;
}) {
  const body = (
    <>
      <span className="chip-ico">
        <Icon name={icon} />
      </span>
      <div className="glow-value">{value}</div>
      <div className="glow-title">{title}</div>
      {sub && <div className="glow-sub">{sub}</div>}
      {tag && <div style={{ marginTop: 10 }}>{tag}</div>}
      {note && <p className="note">{note}</p>}
    </>
  );
  return to ? (
    <Link to={to} className={`glow glow-${tone}`}>
      {body}
    </Link>
  ) : (
    <div className={`glow glow-${tone}`}>{body}</div>
  );
}

export function Avatar({ name, white, size }: { name?: string | null; white?: boolean; size?: "sm" | "lg" }) {
  return <span className={`av ${white ? "w" : ""} ${size ?? ""}`}>{initials(name)}</span>;
}

/** An empty list or page. The art fits the place: "calendar" where things are planned, "lost" for a missing page,
 *  and a neutral empty tray everywhere else. */
export function Empty({ title, children, action, art = "tray" }: { title: string; children?: ReactNode; action?: ReactNode; art?: "calendar" | "lost" | "tray" }) {
  if (art === "tray")
    return (
      <div className="empty">
        <svg width="120" height="92" viewBox="0 0 120 92" aria-hidden="true">
          <ellipse cx="60" cy="84" rx="44" ry="5" fill="var(--blue-soft-2)" />
          <path d="M24 50l10-28h52l10 28v22a6 6 0 0 1-6 6H30a6 6 0 0 1-6-6z" fill="var(--canvas)" stroke="var(--blue)" strokeWidth="2" strokeLinejoin="round" />
          <path d="M24 50h22l4 8h20l4-8h22" fill="none" stroke="var(--blue)" strokeWidth="2" strokeLinejoin="round" />
          <path d="M48 34h24M52 42h16" stroke="var(--blue)" strokeWidth="2" strokeLinecap="round" />
        </svg>
        <h3>{title}</h3>
        {children && <p>{children}</p>}
        {action}
      </div>
    );
  if (art === "lost")
    return (
      <div className="empty">
        <svg width="120" height="92" viewBox="0 0 120 92" aria-hidden="true">
          <ellipse cx="60" cy="84" rx="44" ry="5" fill="var(--blue-soft-2)" />
          <circle cx="54" cy="42" r="24" fill="var(--canvas)" stroke="var(--blue)" strokeWidth="2" />
          <path d="M71 59l16 16" stroke="var(--blue)" strokeWidth="5" strokeLinecap="round" />
          <path d="M46 36c2-6 14-6 15 0 1 5-7 6-7 11" fill="none" stroke="var(--blue)" strokeWidth="2.5" strokeLinecap="round" />
          <circle cx="54" cy="53" r="2" fill="var(--blue)" />
        </svg>
        <h3>{title}</h3>
        {children && <p>{children}</p>}
        {action}
      </div>
    );
  return (
    <div className="empty">
      <svg width="120" height="92" viewBox="0 0 120 92" aria-hidden="true">
        <ellipse cx="60" cy="84" rx="44" ry="5" fill="var(--blue-soft-2)" />
        <rect x="26" y="18" width="68" height="60" rx="8" fill="var(--canvas)" stroke="var(--blue)" strokeWidth="2" />
        <path d="M26 32h68" stroke="var(--blue)" strokeWidth="2" />
        <path d="M40 12v12M80 12v12" stroke="var(--blue)" strokeWidth="2" strokeLinecap="round" />
        <circle cx="60" cy="54" r="11" fill="var(--blue)" />
        <path d="M60 49v10M55 54h10" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
        <circle cx="38" cy="25" r="2.5" fill="#d93a32" />
        <circle cx="46" cy="25" r="2.5" fill="#f2b01e" />
        <circle cx="54" cy="25" r="2.5" fill="#1e9e57" />
        <path d="M100 30c8 4 10 14 4 20" fill="none" stroke="#6c9cf0" strokeWidth="2" strokeLinecap="round" strokeDasharray="3 5" />
      </svg>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function Alert({ tone = "info", title, children, icon }: { tone?: "info" | "warn" | "bad" | "good"; title?: ReactNode; children?: ReactNode; icon?: IconName }) {
  return (
    <div className={`alert ${tone}`} role={tone === "bad" ? "alert" : undefined}>
      <Icon name={icon ?? (tone === "info" ? "info" : tone === "good" ? "check" : "alert")} />
      <div>
        {title && <b>{title}</b>}
        {children}
      </div>
    </div>
  );
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="stackv" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="row" style={{ gap: 10 }}>
          <span className="skel" style={{ width: 36, height: 36, borderRadius: "50%" }} />
          <div style={{ flex: 1, display: "grid", gap: 6 }}>
            <span className="skel" style={{ height: 12, width: `${60 - i * 8}%` }} />
            <span className="skel" style={{ height: 10, width: "35%" }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function LoadError({ error, retry }: { error: string; retry?: () => void }) {
  // The server couldn't be reached: not a fault on this page, and it's being retried automatically.
  if (error === OFFLINE_MESSAGE)
    return (
      <Alert tone="warn" title="Reconnecting to the server…">
        {error}{" "}
        {retry && (
          <button className="btn btn-quiet btn-sm" onClick={retry} style={{ marginLeft: 6 }}>
            Try now
          </button>
        )}
      </Alert>
    );
  return (
    <Alert tone="bad" title="This couldn't be loaded">
      {error}{" "}
      {retry && (
        <button className="btn btn-quiet btn-sm" onClick={retry} style={{ marginLeft: 6 }}>
          Try again
        </button>
      )}
    </Alert>
  );
}

// ---------------- Layout ----------------
/** Neutral name for browser tabs (public-safe: no company or department names). */
// The same name as in the app's sidebar and sign-in page.
export const APP_TITLE = "Digital Marketing";

/** Sets the browser tab title for a page that has no PageHead. */
export function useDocTitle(title: string) {
  useEffect(() => {
    document.title = title ? `${title} · ${APP_TITLE}` : APP_TITLE;
  }, [title]);
}

export function PageHead({
  title,
  sub,
  crumbs,
  actions,
  docTitle,
}: {
  title: ReactNode;
  sub?: ReactNode;
  crumbs?: { to?: string; label: string }[];
  actions?: ReactNode;
  /** Browser tab title, when it should differ from the heading (e.g. "Home" for a greeting). */
  docTitle?: string;
}) {
  // Name the browser tab after the page, so several open tabs can be told apart
  useEffect(() => {
    const t = docTitle ?? (typeof title === "string" ? title : "");
    if (t) document.title = `${t} · ${APP_TITLE}`;
  }, [title, docTitle]);
  return (
    <>
      {crumbs && (
        <nav className="crumbs" aria-label="Breadcrumb">
          {crumbs.map((c, i) => (
            <span key={i} className="row" style={{ gap: 8 }}>
              {i > 0 && <span aria-hidden="true">›</span>}
              {c.to && i < crumbs.length - 1 ? <Link to={c.to}>{c.label}</Link> : <span aria-current={i === crumbs.length - 1 ? "page" : undefined}>{c.label}</span>}
            </span>
          ))}
        </nav>
      )}
      <div className="page-head">
        <div>
          <h1 tabIndex={-1}>{title}</h1>
          {sub && <p>{sub}</p>}
        </div>
        {actions && <div className="row">{actions}</div>}
      </div>
    </>
  );
}

export function Steps({ steps, current, failed, vertical }: { steps: string[]; current: number; failed?: boolean; vertical?: boolean }) {
  return (
    <div className={`steps ${vertical ? "vertical" : ""}`}>
      {steps.map((s, i) => (
        <span key={s} className={`step ${i < current ? "done" : i === current ? (failed ? "fail" : "now") : ""}`}>
          <i>{i < current ? "✓" : failed && i === current ? "!" : i + 1}</i>
          {s}
        </span>
      ))}
    </div>
  );
}

// ---------------- Dialogs ----------------
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
// Open dialogs, innermost last: only the top one reacts to Escape and traps Tab.
const modalStack: string[] = [];

export function Modal({
  title,
  onClose,
  children,
  actions,
  wide,
  guardInput = true,
  dismissible = true,
  onTop = false,
  opaque = false,
}: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  actions?: ReactNode;
  wide?: boolean;
  /** Ask before Escape, the X or a click outside throws away something typed in the dialog. */
  guardInput?: boolean;
  /** false: a dialog that has to be answered with its own buttons (no X; Escape and clicks outside do nothing). */
  dismissible?: boolean;
  /** Above everything else, the full-screen overlays included (e.g. "sign in again"). */
  onTop?: boolean;
  /** Covers the page completely instead of dimming it (nothing behind can be read, e.g. after the session ended). */
  opaque?: boolean;
}) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  /** Set once someone types or picks something in the dialog. The dialog's own Cancel button still closes at once. */
  const typed = useRef(false);
  const guardRef = useRef(guardInput);
  guardRef.current = guardInput;
  const closeRef = useRef(onClose);
  closeRef.current = () => {
    if (!dismissible) return;
    if (guardRef.current && typed.current && !window.confirm("Discard what you've typed in this window?")) return;
    onClose();
  };

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    modalStack.push(id);
    const box = ref.current;
    // Move focus inside, unless a field already took it (autoFocus)
    if (box && !box.contains(document.activeElement)) {
      const first = box.querySelector<HTMLElement>(`.modal-body :is(${FOCUSABLE})`) ?? box.querySelector<HTMLElement>(FOCUSABLE);
      (first ?? box).focus();
    }
    const onKey = (e: KeyboardEvent) => {
      const el = ref.current;
      if (modalStack[modalStack.length - 1] !== id || !el) return;
      // A dialog behind something that's taken over the screen (the first-password overlay) leaves the keys alone.
      if (el.closest("[inert]")) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      // The toasts' buttons (Undo, ×) are part of the Tab cycle too: an Undo for something done in this dialog must be
      // reachable without a mouse.
      const toasts = Array.from(document.querySelectorAll<HTMLElement>(".toast-stack button"));
      // (A radio group is one stop, as the browser does: only its chosen radio. Elements with tabindex -1 are skipped.)
      const items = [...Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)), ...toasts].filter(
        (x) => x.getClientRects().length > 0 && x.tabIndex >= 0 && !(x instanceof HTMLInputElement && x.type === "radio" && !x.checked),
      );
      if (!items.length) {
        e.preventDefault();
        el.focus();
        return;
      }
      // Moves through the dialog's controls and then the toasts' buttons, round and round: never out to the page
      // behind (the toasts sit elsewhere in the page, so the browser's own order would leave the dialog).
      const active = document.activeElement as HTMLElement | null;
      const i = active ? items.indexOf(active) : -1;
      e.preventDefault();
      const next = i < 0 ? (e.shiftKey ? items.length - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + items.length) % items.length;
      items[next].focus();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const i = modalStack.lastIndexOf(id);
      if (i >= 0) modalStack.splice(i, 1);
      // Give focus back to whatever opened the dialog
      if (opener && opener !== document.body && document.contains(opener)) opener.focus();
    };
  }, [id]);

  return (
    <div className={`backdrop${onTop ? " on-top" : ""}${opaque ? " opaque" : ""}`} onMouseDown={(e) => e.target === e.currentTarget && closeRef.current()}>
      <div
        ref={ref}
        tabIndex={-1}
        className={`modal ${wide ? "wide" : ""} ${actions ? "has-actions" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        onInput={() => (typed.current = true)}
        onChange={() => (typed.current = true)}
      >
        <div className="spread modal-head" style={{ marginBottom: 12 }}>
          <h3 id={id}>{title}</h3>
          {dismissible && (
            <button type="button" className="btn btn-icon" aria-label="Close" onClick={() => closeRef.current()}>
              <Icon name="x" />
            </button>
          )}
        </div>
        <div className="modal-body">{children}</div>
        {actions && <div className="actions">{actions}</div>}
      </div>
    </div>
  );
}

/**
 * A record that's gone or no longer open to this person (deleted, reassigned): a heading, a plain reason and a way
 * back, instead of a bare error box.
 */
export function Gone({
  status,
  title,
  back,
  backLabel,
  gone,
  notAllowed,
  children,
}: {
  status: number;
  title: string;
  back: string;
  backLabel: string;
  gone: string;
  notAllowed: string;
  /** Anything worth keeping from the page that's gone (e.g. a reply that wasn't sent). */
  children?: ReactNode;
}) {
  return (
    <>
      <PageHead crumbs={[{ to: back, label: backLabel }, { label: title }]} title={title} />
      <div className="board">
        <Empty art="lost" title={status === 404 ? "It isn't here any more" : "You can't open this one"} action={<LinkButton to={back}>Back to {backLabel}</LinkButton>}>
          {status === 404 ? gone : notAllowed}
        </Empty>
        {children}
      </div>
    </>
  );
}

/** For actions that can't be undone: the person types a word to confirm (as in the components sheet). */
export function ConfirmModal({
  title,
  warning = "This can't be undone.",
  children,
  confirmWord,
  confirmLabel,
  cancelLabel = "Cancel",
  onConfirm,
  onClose,
  busy,
}: {
  title: string;
  warning?: string;
  children?: ReactNode;
  confirmWord?: string;
  confirmLabel: string;
  /** The button that closes without doing it. Use something like "Keep it" when the action itself is a cancel. */
  cancelLabel?: string;
  onConfirm: () => void;
  onClose: () => void;
  busy?: boolean;
}) {
  const [typed, setTyped] = useState("");
  const ok = !confirmWord || typed.trim().toLowerCase() === confirmWord;
  return (
    <Modal
      title={title}
      onClose={onClose}
      guardInput={false}
      actions={
        <>
          <Button variant="quiet" onClick={onClose}>
            {cancelLabel}
          </Button>
          <Button variant="danger" disabled={!ok} loading={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="warn-line">{warning}</p>
      {children}
      {confirmWord && (
        <TextField
          label={
            <>
              Type <b>{confirmWord}</b> to confirm
            </>
          }
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder={confirmWord}
          autoFocus
        />
      )}
    </Modal>
  );
}
