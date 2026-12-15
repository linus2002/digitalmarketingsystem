import { api, ApiError } from "./api";

// Shared types and helpers for scheduling: calendar dates, slots, series, the queue and the checks before scheduling.

export type EventKind = "health" | "holiday" | "season" | "payday" | "custom" | "blackout";
export interface CalEvent {
  key: string;
  id?: number;
  title: string;
  kind: EventKind;
  start: string;
  end: string;
  note?: string | null;
  builtIn: boolean;
  yearly?: boolean;
  /** The team's own dates: the saved first and last day (a yearly date's start/end are the shown year's). */
  storedStart?: string;
  storedEnd?: string;
}
export interface Upcoming extends CalEvent {
  inDays: number;
  planned: number;
}
export interface Slot {
  id: number;
  at: string;
  topic: string;
  note: string | null;
  platforms: string[];
  campaign_id: number | null;
  campaign_name?: string | null;
  series_id: number | null;
  series_name?: string | null;
  series_message?: string | null;
  series_hashtags?: string[] | null;
  post_id: number | null;
}
export interface Series {
  id: number;
  name: string;
  topic: string | null;
  message: string | null;
  hashtags: string[];
  platforms: string[];
  weekdays: number[];
  time_of_day: string;
  every_weeks: number;
  start_day: string;
  end_day: string | null;
  campaign_id: number | null;
  campaign_name?: string | null;
  active: boolean;
  open_slots?: number;
  next_at?: string | null;
}
export interface ScheduleCheck {
  blackout: CalEvent | null;
  warnings: string[];
  events: CalEvent[];
}
export interface QueueSlot {
  dow: number;
  time: string;
}
export interface SchedulingSettings {
  queueSlots: QueueSlot[];
  autoQueue: boolean;
  maxPerDayPerPlatform: number;
  repeatDays: number;
  products: string[];
  reminderHours: number;
  holdHours: number;
  awarenessLeadDays: number;
  showPaydays: boolean;
}

export const DOW_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const DOW_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const EVENT_KIND: Record<EventKind, { label: string; plural: string }> = {
  health: { label: "Health awareness", plural: "Health awareness" },
  holiday: { label: "Holiday", plural: "Holidays" },
  season: { label: "Season", plural: "Seasons" },
  payday: { label: "Payday", plural: "Paydays" },
  custom: { label: "Our date", plural: "Our dates" },
  blackout: { label: "No-post date", plural: "No-post dates" },
};

/** The no-post date a 409 from the server is about, if that's what it was. */
export function blackoutOf(e: unknown): CalEvent | null {
  if (!(e instanceof ApiError) || e.status !== 409) return null;
  const d = e.details as { code?: string; event?: CalEvent } | undefined;
  return d?.code === "blackout" && d.event ? d.event : null;
}

/** "9:00 AM" from "09:00". */
export function fmtHHMM(t: string) {
  const [h, m] = t.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; // same style as fmtPh
}

export const checkAt = (q: { at: string; postId?: number; platforms?: string[]; text?: string }) =>
  // Sent in the body: a long post's text doesn't fit in an address.
  api<ScheduleCheck>("/schedule/check", { body: { at: q.at, postId: q.postId, platforms: q.platforms?.join(","), text: q.text?.slice(0, 12_000) } });

/** "Wed 4 Feb" (or with the year) for a "YYYY-MM-DD" day, without the viewer's time zone moving it. */
export const fmtDay = (day: string, withYear = false) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}) }).format(new Date(`${day}T00:00:00Z`));
export const fmtRange = (a: string, b: string) => (a === b ? fmtDay(a) : `${fmtDay(a)} – ${fmtDay(b)}`);
