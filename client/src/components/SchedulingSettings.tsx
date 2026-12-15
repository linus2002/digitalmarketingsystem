import { useEffect, useState } from "react";
import { api, useLoad } from "../lib/api";
import { DOW_LONG, DOW_SHORT, fmtHHMM, type QueueSlot, type SchedulingSettings } from "../lib/schedule";
import { BUSINESS_TZ_LABEL } from "../lib/format";
import { useToast } from "./Toast";
import { Alert, Button, IconButton, LoadError, SelectField, Skeleton, Switch, TextArea, TextField } from "./ui";
import "../styles/posts.css";

type Form = Omit<SchedulingSettings, "products" | "maxPerDayPerPlatform" | "repeatDays" | "reminderHours" | "holdHours" | "awarenessLeadDays"> & {
  products: string;
  maxPerDayPerPlatform: string;
  repeatDays: string;
  reminderHours: string;
  holdHours: string;
  awarenessLeadDays: string;
};

const toForm = (s: SchedulingSettings): Form => ({
  ...s,
  products: s.products.join("\n"),
  maxPerDayPerPlatform: String(s.maxPerDayPerPlatform),
  repeatDays: String(s.repeatDays),
  reminderHours: String(s.reminderHours),
  holdHours: String(s.holdHours),
  awarenessLeadDays: String(s.awarenessLeadDays),
});
const num = (v: string) => (v.trim() === "" ? NaN : Number(v));

type NumKey = "maxPerDayPerPlatform" | "repeatDays" | "reminderHours" | "holdHours" | "awarenessLeadDays";
/** The same limits the server checks (routes/schedule.ts), said in plain words. */
const LIMITS: Record<NumKey, { min: number; max: number; unit: string }> = {
  maxPerDayPerPlatform: { min: 0, max: 20, unit: "posts" },
  repeatDays: { min: 0, max: 60, unit: "days" },
  reminderHours: { min: 1, max: 336, unit: "hours (two weeks)" },
  holdHours: { min: 0, max: 72, unit: "hours" },
  awarenessLeadDays: { min: 0, max: 90, unit: "days" },
};
const MAX_PRODUCTS = 300;
const MAX_QUEUE_TIMES = 42;

/** What's wrong with each field, if anything. */
function problems(f: Form) {
  const out: Partial<Record<NumKey | "products" | "queueSlots", string>> = {};
  for (const k of Object.keys(LIMITS) as NumKey[]) {
    const v = num(f[k]);
    const l = LIMITS[k];
    if (Number.isNaN(v)) out[k] = "Enter a number.";
    else if (v < l.min || v > l.max) out[k] = l.min === 0 ? `Use 0 to ${l.max} ${l.unit}.` : `Use ${l.min} to ${l.max} ${l.unit}.`;
  }
  if (!out.holdHours && !out.reminderHours && num(f.holdHours) >= num(f.reminderHours)) out.holdHours = "Has to be fewer hours than the reminder.";
  const products = f.products.split("\n").map((x) => x.trim()).filter(Boolean);
  const tooShort = products.filter((x) => x.length < 2);
  const tooLong = products.filter((x) => x.length > 80);
  if (tooShort.length) out.products = `Each needs at least 2 letters: ${tooShort.slice(0, 3).map((x) => `"${x}"`).join(", ")}.`;
  else if (tooLong.length) out.products = `Keep each to 80 characters (${tooLong.length} ${tooLong.length === 1 ? "is" : "are"} longer).`;
  else if (new Set(products).size > MAX_PRODUCTS) out.products = `Up to ${MAX_PRODUCTS} products (there are ${new Set(products).size}).`;
  if (f.queueSlots.length > MAX_QUEUE_TIMES) out.queueSlots = `Up to ${MAX_QUEUE_TIMES} queue times a week.`;
  return out;
}

/** Settings → Scheduling: the posting queue, limits, approval deadlines and calendar reminders. */
export function SchedulingTab({ onDirty }: { onDirty: (dirty: boolean) => void }) {
  const toast = useToast();
  const { data, error, reload } = useLoad(() => api<{ settings: SchedulingSettings }>("/schedule/settings"), []);
  const [f, setF] = useState<Form | null>(null);
  const [saved, setSaved] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [newSlot, setNewSlot] = useState<QueueSlot>({ dow: 1, time: "09:00" });

  useEffect(() => {
    if (!data) return;
    const v = toForm(data.settings);
    setF(v);
    setSaved(JSON.stringify(v));
  }, [data]);
  const dirty = !!f && JSON.stringify(f) !== saved;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  if (error) return <LoadError error={error} retry={reload} />;
  if (!f) return <Skeleton />;

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF({ ...f, [k]: v });
  const errs = problems(f);
  const field = (k: NumKey) => ({
    value: f[k],
    onChange: (e: { target: { value: string } }) => set(k, e.target.value.replace(/[^\d]/g, "")),
    inputMode: "numeric" as const,
    error: errs[k] ?? null,
  });
  const bad = Object.keys(errs).length > 0;
  const slots = [...f.queueSlots].sort((a, b) => a.dow - b.dow || a.time.localeCompare(b.time));

  async function save() {
    setBusy(true);
    try {
      const r = await api<{ settings: SchedulingSettings }>("/schedule/settings", {
        method: "PUT",
        body: {
          queueSlots: f!.queueSlots,
          autoQueue: f!.autoQueue,
          showPaydays: f!.showPaydays,
          products: [...new Set(f!.products.split("\n").map((s) => s.trim()).filter((s) => s.length >= 2))],
          maxPerDayPerPlatform: num(f!.maxPerDayPerPlatform),
          repeatDays: num(f!.repeatDays),
          reminderHours: num(f!.reminderHours),
          holdHours: num(f!.holdHours),
          awarenessLeadDays: num(f!.awarenessLeadDays),
        },
      });
      const v = toForm(r.settings);
      setF(v);
      setSaved(JSON.stringify(v));
      toast.ok("Scheduling settings saved");
    } catch (e) {
      // A server message names the field ("reminderHours: …"): say it in words.
      const label: Record<string, string> = {
        maxPerDayPerPlatform: "Posts a day on one platform",
        repeatDays: "Days between posts about the same product",
        reminderHours: "Remind this many hours before",
        holdHours: "Report as late this many hours before",
        awarenessLeadDays: "Warn about awareness dates",
        products: "Products and medicines",
        queueSlots: "Queue times",
      };
      const msg = (e as Error).message.replace(/^(\w+)(\.\d+)?:\s*/, (m, k: string) => (label[k] ? `${label[k]}: ` : m));
      toast.err("Couldn't save", msg);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stackv" style={{ gap: 20 }}>
      <section className="board stackv" style={{ gap: 14 }}>
        <div>
          <h3 className="mt0">Posting queue</h3>
          <p className="muted mt0">
            The weekly times posts go out when someone presses <b>Add to queue</b>. Each approved post takes the next open time ({BUSINESS_TZ_LABEL}), skipping no-post
            dates and times that already have a post.
          </p>
        </div>
        {slots.length ? (
          <ul className="sch-slots">
            {slots.map((s) => (
              <li key={`${s.dow}-${s.time}`}>
                <span>
                  <b>{DOW_SHORT[s.dow]}</b> {fmtHHMM(s.time)}
                </span>
                <IconButton
                  icon="x"
                  label={`Remove ${DOW_LONG[s.dow]} ${fmtHHMM(s.time)}`}
                  onClick={() => set("queueSlots", f.queueSlots.filter((x) => !(x.dow === s.dow && x.time === s.time)))}
                />
              </li>
            ))}
          </ul>
        ) : (
          <Alert tone="warn" title="No queue times">
            Add at least one, or <b>Add to queue</b> has nowhere to put posts.
          </Alert>
        )}
        <div className="row sch-add" style={{ gap: 8, alignItems: "flex-end" }}>
          <SelectField label="Day" value={String(newSlot.dow)} onChange={(e) => setNewSlot({ ...newSlot, dow: Number(e.target.value) })} options={DOW_LONG.map((d, i) => ({ value: i, label: d }))} />
          <TextField label="Time" type="time" value={newSlot.time} onChange={(e) => setNewSlot({ ...newSlot, time: e.target.value })} />
          <Button
            variant="secondary"
            icon="plus"
            disabled={!/^\d{2}:\d{2}$/.test(newSlot.time) || f.queueSlots.some((x) => x.dow === newSlot.dow && x.time === newSlot.time)}
            onClick={() => set("queueSlots", [...f.queueSlots, newSlot])}
          >
            Add time
          </Button>
        </div>
        {errs.queueSlots && <Alert tone="warn">{errs.queueSlots}</Alert>}
        <Switch label="Queue a post when it's approved without a time" checked={f.autoQueue} onChange={(v) => set("autoQueue", v)} />
      </section>

      <section className="board stackv" style={{ gap: 14 }}>
        <div>
          <h3 className="mt0">Limits</h3>
          <p className="muted mt0">Warnings shown before scheduling. They don't stop a post; they make sure someone looks twice.</p>
        </div>
        <div className="grid g2">
          <TextField label="Posts a day on one platform" {...field("maxPerDayPerPlatform")} hint="Warn above this many. 0 turns it off." />
          <TextField label="Days between posts about the same product" {...field("repeatDays")} hint="Warn when a product below is in another post this close. 0 turns it off." />
        </div>
        <TextArea
          label="Products and medicines to watch"
          optional
          rows={4}
          value={f.products}
          onChange={(e) => set("products", e.target.value)}
          error={errs.products ?? null}
          hint="One per line. A post naming one warns if another post names it within the days above."
        />
      </section>

      <section className="board stackv" style={{ gap: 14 }}>
        <div>
          <h3 className="mt0">Approval deadlines</h3>
          <p className="muted mt0">For posts with a planned time that aren't approved and scheduled yet.</p>
        </div>
        <div className="grid g2">
          <TextField label="Remind this many hours before" {...field("reminderHours")} hint="The author, approvers or pharmaceutical team, whoever has to act next." />
          <TextField
            label="Report as late this many hours before"
            {...field("holdHours")}
            hint="The author and approvers are told it won't go out on time. An unapproved post is never published."
          />
        </div>
      </section>

      <section className="board stackv" style={{ gap: 14 }}>
        <div>
          <h3 className="mt0">Calendar</h3>
        </div>
        <div className="grid g2">
          <TextField label="Warn about awareness dates this many days ahead" {...field("awarenessLeadDays")} hint="When nothing is planned for one yet. 0 turns it off." />
          <div style={{ alignSelf: "center" }}>
            <Switch label="Show paydays (the 15th and the last day of the month)" checked={f.showPaydays} onChange={(v) => set("showPaydays", v)} />
          </div>
        </div>
      </section>

      <div className="row" style={{ justifyContent: "flex-end" }}>
        {dirty && <span className="note mt0">{bad ? "Fix the fields marked above to save" : "Unsaved changes"}</span>}
        <Button variant="primary" loading={busy} disabled={!dirty || bad} onClick={save}>
          Save scheduling settings
        </Button>
      </div>
    </div>
  );
}
