import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { ReopenedPost } from "../lib/reopened";
import { api, ApiError, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { ago, bizToday, BUSINESS_TZ_LABEL, fmtBiz, fmtDate, fmtNum, fromBizInput, POST_STATUS, soonTodayPh, toBizInput } from "../lib/format";
import { useToast } from "../components/Toast";
import { Icon } from "../components/Icons";
import { Alert, Avatar, Button, ConfirmModal, Gone, LoadError, Modal, PageHead, Seg, SelectField, Skeleton, StatusTag, Steps, Tag, TextArea, TextField } from "../components/ui";
import { MediaPreview, MediaUpload, type UploadedMedia } from "../components/MediaUpload";
import { GalleryPicker } from "../components/GalleryPicker";
import { RevisionModal } from "../components/EditorBot";
import { PostBotsCard } from "../components/BotWatch";
import { BoldField } from "../components/TextFormat";
import { toFacebookText } from "../lib/fbText";
import { LeaveGuard } from "../components/LeaveGuard";
import { PLATFORM, PLATFORM_KEYS, PlatformPicker, platformsOf, TargetList, type PlatformKey, type Target } from "../components/Platforms";
import { platformProblem } from "../lib/platformRules";
import { SuggestedTimes } from "../components/BestTimes";
import { QueueButton, ScheduleCheckNote, ScheduleTools } from "../components/ScheduleTools";
import { blackoutOf, type Slot } from "../lib/schedule";
import "../styles/posts.css";

// ---------------- Shared helpers for the posts pages ----------------

export interface AppStatus {
  ai?: unknown;
  facebook?: { connected: boolean; pageName?: string };
  publishTestMode?: boolean;
  messengerTestMode?: boolean;
  businessName?: string;
}

let statusCache: { at: number; p: Promise<AppStatus | null> } | null = null;

/** GET /api/status, cached for a minute. null while loading or if it isn't available. */
export function useAppStatus() {
  const [s, setS] = useState<AppStatus | null>(null);
  useEffect(() => {
    let alive = true;
    if (!statusCache || Date.now() - statusCache.at > 60_000) {
      statusCache = {
        at: Date.now(),
        p: api<AppStatus>("/status").catch(() => {
          statusCache = null;
          return null;
        }),
      };
    }
    void statusCache.p.then((v) => alive && setS(v));
    return () => {
      alive = false;
    };
  }, []);
  return s;
}

/** Where "back" goes: pages linking here may pass `state={{ from: { to, label } }}`. */
export type FromState = { from?: { to: string; label: string } } | null;

const PAGE_HOSTS = /(^|\.)(facebook\.com|fb\.watch|fb\.com|instagram\.com|youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|drive\.google\.com|docs\.google\.com|dropbox\.com)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm)$/i;

/** Names and addresses that aren't on the public internet. Keep in step with server/src/lib/safeFetch.ts isPrivateHost. */
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return true;
  if (!h.includes(".") && !h.includes(":")) return true; // single-label intranet name
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const c = Number(v4[3]);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
      // Special-use ranges: IETF protocol assignments, documentation and benchmarking networks.
      (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
    );
  }
  if (h.includes(":")) {
    const w = ipv6Words(h);
    if (!w) return true; // not a valid address: refused rather than guessed at
    const v4of = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    const zeros = (n: number) => w.slice(0, n).every((x) => x === 0);
    // IPv4 inside IPv6 is judged as the IPv4 address: mapped, compatible, NAT64, 6to4 and Teredo.
    if (zeros(5) && w[5] === 0xffff) return isPrivateHost(v4of(w[6], w[7]));
    if (zeros(6)) return w[6] === 0 && w[7] <= 1 ? true : isPrivateHost(v4of(w[6], w[7]));
    if (w[0] === 0x64 && w[1] === 0xff9b) return w[2] === 1 || isPrivateHost(v4of(w[6], w[7]));
    if (w[0] === 0x2002) return isPrivateHost(v4of(w[1], w[2]));
    if (w[0] === 0x2001 && w[1] === 0) return isPrivateHost(v4of(w[6] ^ 0xffff, w[7] ^ 0xffff));
    return (
      (w[0] & 0xfe00) === 0xfc00 || // unique local
      (w[0] & 0xffc0) === 0xfe80 || // link-local
      (w[0] & 0xffc0) === 0xfec0 || // site-local (old)
      (w[0] & 0xff00) === 0xff00 || // multicast
      (w[0] === 0x100 && w[1] === 0 && w[2] === 0 && w[3] === 0) || // discard
      (w[0] === 0x2001 && w[1] === 0xdb8) // documentation
    );
  }
  return false;
}

/** An IPv6 address as its 8 numbers, or null if it isn't one. Handles "::" and a trailing dotted IPv4 part. */
function ipv6Words(h: string): number[] | null {
  let s = h.split("%")[0];
  const dotted = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    if ([a, b, c, d].some((x) => x > 255)) return null;
    s = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (x: string) => (x ? x.split(":") : []);
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array(fill).fill("0"), ...tail];
  if (all.length !== 8 || all.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return all.map((x) => parseInt(x, 16));
}

/** "getmeds.ph/promo" → "https://getmeds.ph/promo": a web address typed without its start gets https:// added. */
export function fullLink(raw: string): string {
  const v = raw.trim();
  if (!v || /^[a-z][a-z0-9+.-]*:/i.test(v)) return v;
  return /^[\w-]+(\.[\w-]+)+([/:?#]|$)/.test(v) ? `https://${v.replace(/^\/\//, "")}` : v;
}

/** Same rules as the server (posts.ts link_url). Returns a message, or null when fine/empty. */
export function linkProblem(raw: string): string | null {
  const v = fullLink(raw);
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return "That isn't a web address. Type it like getmeds.ph/promo or https://getmeds.ph/promo";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "The link must be a web address starting with https://";
  if (!u.hostname.includes(".") && !u.hostname.includes(":")) return "That isn't a full web address. Type it like getmeds.ph/promo";
  if (u.username || u.password) return "The link can't contain a username or password.";
  if (isPrivateHost(u.hostname)) return "The link must be a public website (not localhost or a private network).";
  if (v.length > 1000) return "The link is too long (up to 1,000 characters).";
  return null;
}

/** The longest post text the server takes. */
const MESSAGE_MAX = 5000;

/** Same rules as the server (server/src/routes/posts.ts mediaUrl). Returns a message, or null when fine/empty. */
export function mediaProblem(kind: "image" | "video", raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return `That isn't a full web address. It should start with https://`;
  }
  if (u.protocol !== "https:") return `The ${kind} link must start with https://`;
  if (u.username || u.password) return `The ${kind} link can't contain a username or password.`;
  if (isPrivateHost(u.hostname)) return `The ${kind} link must be on a public website the platforms can reach (not localhost or a private network).`;
  if (PAGE_HOSTS.test(u.hostname)) return `That's a link to a web page, not the ${kind} file itself. Use a direct link to the file.`;
  if (kind === "video" && !VIDEO_EXT.test(u.pathname)) return "The video link must point directly to a .mp4, .mov, .m4v or .webm file.";
  return null;
}

/**
 * Message + hashtags as they'll be published (same whole-tag rule as the server's composeMessage). bold: false keeps
 * **bold** as typed, for the compliance check (it checks the plain words).
 */
export function composePreview(message: string, hashtags: string[], bold = true) {
  const text = message.trim();
  const present = new Set((text.match(/#[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.toLowerCase()));
  const tags: string[] = [];
  for (const raw of hashtags) {
    const h = raw.trim();
    if (!h) continue;
    const tag = h.startsWith("#") ? h : `#${h}`;
    if (present.has(tag.toLowerCase())) continue;
    present.add(tag.toLowerCase());
    tags.push(tag);
  }
  const all = tags.length ? `${text}\n\n${tags.join(" ")}` : text;
  // **bold** shows as bold letters, as it will on Facebook.
  return bold ? toFacebookText(all) : all;
}

/** A sensible default time on a Philippine day: 09:00, or the next full hour when that's already past today. */
export function defaultSlot(day: string) {
  if (day !== bizToday()) return `${day}T09:00`;
  const phHour = new Date(Date.now() + 8 * 3_600_000).getUTCHours();
  const h = Math.max(9, phHour + 1);
  // Late in the evening the next full hour is tomorrow: the soonest time still today instead.
  return h > 23 ? `${day}T${soonTodayPh()}` : `${day}T${String(h).padStart(2, "0")}:00`;
}


/**
 * The time offered for approving or scheduling: the planned time when it's still ahead; when it has passed, the same
 * time of day on the next day it's still ahead (the time the writer chose, not an arbitrary "an hour from now").
 */
const futureBizInput = (v: string | null | undefined) => {
  if (!v) return toBizInput(new Date(Date.now() + 3600_000));
  let t = new Date(v).getTime();
  while (t <= Date.now() + 60_000) t += 86_400_000;
  return toBizInput(new Date(t));
};

// ---------------- Page ----------------

interface Post {
  id: number;
  title: string;
  message: string;
  hashtags: string[];
  image_url: string | null;
  video_url: string | null;
  media_id?: number | null;
  media_kind?: "image" | "video" | null;
  media_mime?: string | null;
  media_name?: string | null;
  media_size?: number | null;
  extra_media_ids?: number[];
  ig_format?: "feed" | "story";
  image_prompt: string | null;
  link_url: string | null;
  campaign_id: number | null;
  campaign_name: string | null;
  status: string;
  scheduled_at: string | null;
  published_at: string | null;
  next_attempt_at: string | null;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  fb_post_id: string | null;
  ai_generated: boolean;
  source_topic: string | null;
  created_by: number | null;
  created_by_name: string | null;
  last_edited_by?: number | null;
  last_edited_by_name?: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  updated_at: string;
  targets?: Target[] | null;
  expires_at?: string | null;
  expired_at?: string | null;
  deadline_missed_at?: string | null;
  /** A different caption for some platforms (they publish it instead of the text and hashtags). */
  captions?: Partial<Record<PlatformKey, string>> | null;
}
interface Decide {
  ok: boolean;
  reason: string | null;
  onlyOne: boolean;
}
interface Detail {
  post: Post;
  reviews: { id: number; decision: string; comment: string | null; user_name: string | null; created_at: string }[];
  logs: { id: number; attempt: number; status: string; message: string; created_at: string }[];
  stats: { reach: number | null; impressions: number | null; reactions: number; comments: number; shares: number; clicks: number | null; permalink_url: string | null; updated_at: string } | null;
  /** Each platform's own numbers (read with the analytics sync). */
  platformStats?: PlatformStat[];
  /** The compliance check on the saved post, and the pharmaceutical team's sign-off (valid while the wording is unchanged). */
  compliance: {
    /** Blocking issues carry signedOff: whether a valid sign-off covers them. */
    issues: (ComplianceIssue & { signedOff?: boolean })[];
    blocking: number;
    /** Blocking issues no valid sign-off covers. */
    open?: number;
    cleared: boolean;
    /** The video's subtitles are still being written: approving and scheduling wait (pendingText says why). */
    pending?: boolean;
    pendingText?: string | null;
    signoff: { byName: string; at: string; note: string; valid: boolean } | null;
  };
  /** May this person approve / sign off this post under the two-person rule? onlyOne: allowed because nobody else could. */
  decide?: { approve: Decide; signoff: Decide };
  links: { code: string; platform: PlatformKey; original_url: string; short_url: string; clicks: number; visitors: number; inquiries: number; last_click: string | null }[];
  preview: string;
}

interface PlatformStat {
  platform: PlatformKey;
  views: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  clicks: number | null;
  fetched_at: string;
}

export interface ComplianceIssue {
  rule: string;
  level: "block" | "warn";
  text: string;
  match?: string;
  fix?: string;
  add?: string;
}
type Check = { issues: ComplianceIssue[]; blocking: number; hasDisclaimer: boolean; disclaimer: string };

type Form = {
  title: string;
  message: string;
  hashtags: string;
  image_url: string;
  video_url: string;
  media: UploadedMedia | null;
  /** More uploaded images after the main one (carousel). */
  extra: number[];
  ig_format: "feed" | "story";
  image_prompt: string;
  link_url: string;
  campaign_id: string;
  planned: string;
  platforms: PlatformKey[];
  /** Per-platform captions (shown, and can be cleared here; written in the AI studio). */
  captions: Partial<Record<PlatformKey, string>>;
};

const EMPTY: Form = { title: "", message: "", hashtags: "", image_url: "", video_url: "", media: null, extra: [], ig_format: "feed", image_prompt: "", link_url: "", campaign_id: "", planned: "", platforms: ["facebook"], captions: {} };
/** Captions with text, in a fixed order (to compare two sets). */
const captionList = (c: Partial<Record<PlatformKey, string>> | null | undefined) =>
  Object.entries(c ?? {})
    .filter(([, t]) => (t ?? "").trim())
    .sort(([a], [b]) => a.localeCompare(b));
const EDITABLE = ["draft", "changes_requested", "in_review", "approved", "scheduled", "failed"];
/** Statuses where a content change sends the post back for approval (matches the server). */
const RESETS_APPROVAL = ["approved", "scheduled", "in_review", "failed"];
const DELETABLE = ["draft", "changes_requested", "cancelled", "failed"];
const DECISION: Record<string, string> = {
  submitted: "Sent for review",
  approved: "Approved",
  changes_requested: "Asked for changes",
  comment: "Comment",
  scheduled: "Scheduled",
  unscheduled: "Unscheduled",
  cancelled: "Cancelled",
};

function stepIndex(status: string) {
  return { draft: 0, changes_requested: 0, in_review: 1, approved: 2, scheduled: 3, publishing: 3, failed: 3, published: 5, cancelled: 0 }[status] ?? 0;
}

/** "Facebook, Instagram and X" */
const platformNames = (ps: PlatformKey[]) => {
  const n = ps.map((p) => PLATFORM[p].short);
  return n.length > 1 ? `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}` : (n[0] ?? "Facebook");
};

const splitTags = (s: string) => s.split(/[\s,]+/).map((h) => h.trim()).filter(Boolean).map((h) => (h.startsWith("#") ? h : `#${h}`));

function formFrom(post: Post): Form {
  return {
    title: post.title,
    message: post.message,
    hashtags: post.hashtags.join(" "),
    image_url: post.image_url ?? "",
    video_url: post.video_url ?? "",
    media: post.media_id && post.media_kind ? { id: post.media_id, kind: post.media_kind, name: post.media_name ?? "Uploaded file", size: post.media_size ?? undefined, mime: post.media_mime ?? null } : null,
    extra: post.extra_media_ids ?? [],
    ig_format: post.ig_format ?? "feed",
    image_prompt: post.image_prompt ?? "",
    link_url: post.link_url ?? "",
    campaign_id: post.campaign_id ? String(post.campaign_id) : "",
    planned: toBizInput(post.scheduled_at),
    platforms: platformsOf(post),
    captions: { ...(post.captions ?? {}) },
  };
}

const LEAVE_MSG = "You have unsaved changes to this post. Leave without saving?";

/** The save was refused because someone else saved the post first (PATCH with an older updated_at). */
const isStale = (e: unknown) => e instanceof ApiError && e.status === 409 && (e.details as { code?: string } | undefined)?.code === "stale";

export function PostEditorPage() {
  const { id } = useParams();
  const isNew = !id;
  const [params] = useSearchParams();
  const nav = useNavigate();
  const location = useLocation();
  const from = (location.state as FromState)?.from;
  const back = from?.to && from.label ? from : { to: "/posts", label: "Posts" };
  const { user, can } = useAuth();
  const toast = useToast();
  const appStatus = useAppStatus();
  const detail = useLoad(() => (isNew ? Promise.resolve(null) : api<Detail>(`/posts/${id}`)), [id]);
  const campaigns = useLoad(() => api<{ campaigns: { id: number; name: string; status: string }[] }>("/campaigns"), []);

  const [form, setForm] = useState<Form>(EMPTY);
  const [showLinks, setShowLinks] = useState(false);
  const [revising, setRevising] = useState(false);
  /** A revision the Editor Bot suggested on its own, opened from "The bots on this post". */
  const [botRevision, setBotRevision] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [signoffOpen, setSignoffOpen] = useState(false);
  const [signoffNote, setSignoffNote] = useState("");
  const [schedAt, setSchedAt] = useState("");
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesText, setChangesText] = useState("");
  const [comment, setComment] = useState("");
  const [confirm, setConfirm] = useState<null | "delete" | "publish" | "cancel" | "unschedule">(null);
  const [videoBroken, setVideoBroken] = useState(false);
  /** Someone who approves allowed this post on a no-post date. */
  const [allowBlackout, setAllowBlackout] = useState(false);
  /** Publish now has its own "allow the no-post date" tick: one given for a scheduled time doesn't carry over. */
  const [allowNow, setAllowNow] = useState(false);
  /** Retrying on a no-post date: asks (in the app's own dialog) before sending anyway. */
  const [retryBlackout, setRetryBlackout] = useState<string | null>(null);
  /** New post written for a reserved calendar slot (?slot=). */
  const [slotId, setSlotId] = useState<number | null>(null);
  const slotPlatforms = useRef(false);
  const slotReq = useRef(0);
  /** The form as it is now, to tell whether it changed while a save was on its way. */
  const formRef = useRef(form);
  formRef.current = form;

  const post = detail.data?.post;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  /** The version the form was loaded from: sent with each save, so a colleague's newer save is never overwritten. */
  const baseAt = useRef<string | null>(null);
  /**
   * The exact version our own change gave this post (a save, an action, a video change that sent it back to draft): taken
   * in as ours when it arrives, so it isn't reported as someone else's change. Only that version: an action that changed
   * nothing (a sign-off, a platform's time on an unscheduled post) sets nothing, so a colleague's save is still reported.
   */
  const expectAt = useRef<string | null>(null);
  /** Subtitle lines being corrected and not saved yet (they have their own Save button). */
  const [subsDirty, setSubsDirty] = useState(false);
  const subsDirtyRef = useRef(subsDirty);
  subsDirtyRef.current = subsDirty;
  /** What this person had typed when their save was refused because someone else saved first: kept to copy. */
  const [stale, setStale] = useState<Form | null>(null);
  /** The text an Editor Bot revision was made from: it's only applied while the text is still that. */
  const revBase = useRef<string | null>(null);

  // Fill the form from the server only when a different version of the post arrives and there are
  // no unsaved edits, so reloading after an action (comment, schedule, …) never wipes what's typed.
  const postKey = post ? `${post.id}:${post.updated_at}` : null;
  useEffect(() => {
    if (!post || !postKey || postKey === loadedKey) return;
    if (!dirty) {
      setLoadedKey(postKey);
      baseAt.current = post.updated_at;
      setForm(formFrom(post));
      setSchedAt(futureBizInput(post.scheduled_at));
    } else if (expectAt.current && sameTime(post.updated_at, expectAt.current)) {
      expectAt.current = null;
      setLoadedKey(postKey);
      baseAt.current = post.updated_at;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [postKey, dirty, loadedKey]);
  const serverChanged = !!post && !!loadedKey && postKey !== loadedKey && dirty;

  // Settings → Scheduling: approving without a time puts the post in the queue (for people who can schedule).
  const scheduling = useLoad(() => (isNew ? Promise.resolve(null) : api<{ settings: { autoQueue: boolean } }>("/schedule/settings")), [isNew]);
  const autoQueue = !!scheduling.data?.settings.autoQueue && can("posts.schedule");

  // An allowance is for one no-post date: a different time needs it again.
  useEffect(() => setAllowBlackout(false), [schedAt]);

  // A video change (cover, subtitles) sent posts back to draft: show this post's new status straight away.
  useEffect(() => {
    if (isNew) return;
    // Only this post's own new version counts as ours, and only if it was made from the version the form is based on:
    // a colleague's save in between must still be reported, never taken in under unsaved edits.
    const onReopened = (e: Event) => {
      const mine = ((e as CustomEvent<ReopenedPost[] | undefined>).detail ?? []).find((p) => String(p.id) === id);
      if (mine && baseAt.current && sameTime(mine.before, baseAt.current)) expectAt.current = mine.after;
      void detail.reload();
    };
    // A video change that sent nothing back (cover, subtitles, transcript): just shown again. Not counted as ours: the
    // version that arrives may be a colleague's save, which must still be reported, never taken in under unsaved edits.
    const onMediaChanged = () => void detail.reload();
    window.addEventListener("posts-reopened", onReopened);
    window.addEventListener("post-media-changed", onMediaChanged);
    return () => {
      window.removeEventListener("posts-reopened", onReopened);
      window.removeEventListener("post-media-changed", onMediaChanged);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNew]);

  // New post: prefill from ?date= (a Philippine day) and ?campaign=
  useEffect(() => {
    if (!isNew) return;
    setLoadedKey(null);
    const d = params.get("date");
    setForm({ ...EMPTY, planned: d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? defaultSlot(d) : "", campaign_id: params.get("campaign") ?? "" });
    setSchedAt(futureBizInput(null));
    setDirty(false);
    dirtyRef.current = false;
    // A fresh form takes the default platforms again (a previous slot's platforms don't carry over).
    slotPlatforms.current = false;
    // A reserved slot: its time, topic, platforms and campaign, and the series' starting text.
    const sid = Number(params.get("slot"));
    setSlotId(null);
    // Only the newest slot's answer counts, and never over what the writer has started typing.
    const slotSeq = ++slotReq.current;
    if (sid > 0)
      api<{ slot: Slot }>(`/schedule/slots/${sid}`)
        .then(({ slot }) => {
          if (slotSeq !== slotReq.current) return;
          if (slot.post_id) return toast.err("A post was already written for this slot", "Open it from the calendar.");
          if (dirtyRef.current) return toast.err("The slot's details weren't filled in", "You'd already started writing. Open the slot again to start from it.");
          setSlotId(slot.id);
          setForm((f) => ({
            ...f,
            title: slot.topic,
            message: slot.series_message ?? f.message,
            hashtags: (slot.series_hashtags ?? []).join(" ") || f.hashtags,
            planned: toBizInput(slot.at),
            campaign_id: slot.campaign_id ? String(slot.campaign_id) : f.campaign_id,
            platforms: slot.platforms.length ? (slot.platforms as PlatformKey[]) : f.platforms,
          }));
          // The slot's own platforms win over the default ones, whichever answer arrives first.
          if (slot.platforms.length) slotPlatforms.current = true;
        })
        .catch((e) => toast.err("Couldn't open the slot", (e as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNew, params]);

  // A new post starts with the default platforms an admin chose (Settings → Social accounts), unless the
  // writer has already changed anything. Facebook if they can't be loaded.
  const defaults = useLoad(() => (isNew ? api<{ platforms: PlatformKey[] }>("/platforms/defaults") : Promise.resolve(null)), [isNew]);
  useEffect(() => {
    if (!isNew || dirtyRef.current || slotPlatforms.current || !defaults.data?.platforms.length) return;
    setForm((f) => ({ ...f, platforms: defaults.data!.platforms }));
  }, [isNew, defaults.data, params]);

  // Live brand-rule check while typing; only the newest answer counts.
  const checkSeq = useRef(0);
  useEffect(() => {
    const t = setTimeout(() => {
      const seq = ++checkSeq.current;
      if (!form.message.trim()) return setCheck(null);
      // Everything that gets published is checked: the title, the text and the hashtags. The plain words (**bold** as
      // typed, not as bold letters), so bold text is checked like the rest.
      api<Check>("/studio/check", { body: { text: `${form.title}\n${composePreview(form.message, splitTags(form.hashtags), false)}` } })
        .then((r) => {
          if (seq === checkSeq.current) setCheck(r);
        })
        .catch(() => undefined);
    }, 600);
    return () => clearTimeout(t);
  }, [form.title, form.message, form.hashtags]);

  useEffect(() => setVideoBroken(false), [form.video_url]);

  const set = (k: keyof Form) => (e: { target: { value: string } }) => {
    setForm((f) => ({ ...f, [k]: e.target.value }));
    setDirty(true);
  };

  // From the latest form (formRef), not this render's: a request sent after an await must carry what was typed meanwhile.
  const payload = (form: Form = formRef.current) => ({
    title: form.title.trim(),
    message: form.message,
    hashtags: splitTags(form.hashtags),
    image_url: form.media ? null : form.image_url.trim() || null,
    video_url: form.media ? null : form.video_url.trim() || null,
    media_id: form.media?.id ?? null,
    extra_media_ids: form.media?.kind === "image" ? form.extra : [],
    ig_format: form.ig_format,
    image_prompt: form.image_prompt.trim() || null,
    link_url: fullLink(form.link_url) || null,
    campaign_id: form.campaign_id ? Number(form.campaign_id) : null,
    platforms: form.platforms,
    captions: form.captions,
    ...(post?.status !== "scheduled" ? { scheduled_at: fromBizInput(form.planned) } : {}),
    ...(isNew && slotId ? { slot_id: slotId } : {}),
    // The version these edits are based on: the server refuses the save if someone else saved since.
    ...(!isNew && baseAt.current ? { updated_at: baseAt.current } : {}),
  });

  /**
   * Our own request's answer: the post version it made (when it made a new one) is ours. Taken in when it arrives, even
   * under unsaved edits; anything else that arrives is still reported as someone else's change.
   */
  function ownVersion(r: unknown) {
    const at = (r as { post?: { updated_at?: unknown } } | null | undefined)?.post?.updated_at;
    if (typeof at === "string" && !(baseAt.current && sameTime(at, baseAt.current))) expectAt.current = at;
  }

  /** The version shown on the page: a sign-off or approval is for that wording, and refused if the post changed since. */
  const shownAt = () => baseAt.current ?? post?.updated_at ?? "";

  /**
   * Runs an action; resolves true on success. The form is only marked saved when `saved` is set. `seen`: the action
   * was for the version shown (shownAt), so a refusal because the post changed just reloads it (nothing typed to keep).
   */
  async function run(label: string, fn: () => Promise<unknown>, okMsg?: string, opts: { saved?: boolean; reload?: boolean; seen?: boolean } = {}): Promise<boolean> {
    setBusy(label);
    const sent = formRef.current;
    try {
      // The version our action made (if any) is ours: fn returns the server's answer ({ post }) for that.
      ownVersion(await fn());
      // Anything typed while the save was on its way stays (and stays unsaved), instead of being replaced by the saved copy.
      if (opts.saved && formRef.current === sent) setDirty(false);
      if (okMsg) toast.ok(okMsg);
      if (opts.reload !== false) await detail.reload();
      return true;
    } catch (e) {
      if (isStale(e)) {
        if (opts.seen) void detail.reload();
        else keepStale();
      }
      toast.err("That didn't work", (e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  }

  /**
   * Puts an accepted Editor Bot revision in the text, only if the text is still what it was made from: otherwise it
   * would overwrite newer edits with a version of older wording.
   */
  function applyRevision(t: string) {
    if (!editable) return;
    if (revBase.current !== null && formRef.current.message !== revBase.current) {
      toast.err("The revision wasn't put in", "The post text changed since it was made. Ask the Editor Bot to revise the text as it is now.");
      return;
    }
    setForm((f) => ({ ...f, message: t }));
    setDirty(true);
  }

  /** Someone else saved first: their version is shown above the form, and what this person typed is kept to copy. */
  function keepStale() {
    const f = formRef.current;
    setStale({ ...f, captions: { ...f.captions }, extra: [...f.extra] });
    void detail.reload();
  }

  /** Saves what was typed while a new post's first save was running (tried twice). False if it couldn't be. */
  async function saveTyped(postId: number) {
    for (let i = 0; i < 2; i++) {
      try {
        await api(`/posts/${postId}`, { method: "PATCH", body: payload() });
        return true;
      } catch {
        /* tried again once */
      }
    }
    return false;
  }

  async function save() {
    if (isNew) {
      setBusy("save");
      try {
        const sent = formRef.current;
        const r = await api<{ post: { id: number }; warning?: string }>("/posts", { body: payload() });
        // Typed while it was saving: saved too, before the page moves to the new post (which starts from the server).
        const lost = formRef.current !== sent && !(await saveTyped(r.post.id));
        setDirty(false);
        dirtyRef.current = false;
        if (lost) toast.warn("Draft saved, without your last few changes", "They were typed while it was saving and couldn't be added. Check the text and type them again.");
        else if (r.warning) toast.warn("Draft saved", r.warning);
        else toast.ok("Draft saved");
        nav(`/posts/${r.post.id}`, { replace: true, state: location.state });
      } catch (e) {
        toast.err("Couldn't save", (e as Error).message);
      } finally {
        setBusy(null);
      }
      return;
    }
    await run(
      "save",
      async () => {
        const r = await api<{ resetApproval: boolean }>(`/posts/${id}`, { method: "PATCH", body: payload() });
        if (r.resetApproval) toast.ok("Saved. It needs approval again", "Because the content changed after review.");
        else toast.ok("Saved");
        return r;
      },
      undefined,
      { saved: true },
    );
  }

  async function saveThen(action: string, body?: unknown, okMsg?: string) {
    const hadEdits = dirty;
    const sent = formRef.current;
    let saved: unknown = null;
    const ok = await run(
      action,
      async () => {
        if (hadEdits) {
          saved = await api(`/posts/${id}`, { method: "PATCH", body: payload() });
          ownVersion(saved);
          // Only what was sent counts as saved: anything typed meanwhile stays (and stays unsaved).
          if (formRef.current === sent) setDirty(false);
        }
        try {
          return await api(`/posts/${id}/${action}`, { body: body ?? {} });
        } catch (e) {
          // The edits were saved; say so rather than "That didn't work" for everything.
          if (hadEdits) throw new Error(`Your changes were saved, but: ${(e as Error).message}`);
          throw e;
        }
      },
      okMsg,
    );
    // Saved, but the next step was refused: show the saved version (it's ours, not "someone else's change").
    if (!ok && saved) await detail.reload();
    return ok;
  }

  async function addComment() {
    setBusy("comment");
    try {
      await api(`/posts/${id}/comment`, { body: { comment } });
      setComment("");
      // Only the history changes: refresh it without touching the post or the form.
      const d = await api<Detail>(`/posts/${id}`);
      detail.setData((cur) => (cur ? { ...cur, reviews: d.reviews } : cur));
    } catch (e) {
      toast.err("Couldn't add the comment", (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  function discardAndReload() {
    setLoadedKey(null);
    setDirty(false);
    void detail.reload();
  }

  if (!isNew && detail.loading && !detail.data) return <Skeleton rows={5} />;
  // Gone or no longer open to this person: also when it happens after the page loaded (no stale page with live buttons).
  if (detail.error && (detail.errorStatus === 404 || detail.errorStatus === 403))
    return <Gone status={detail.errorStatus} title="Post" back="/posts" backLabel="Posts" gone="This post was deleted." notAllowed="Your role can't open this post." />;
  if (detail.error && !detail.data) return <LoadError error={detail.error} retry={detail.reload} />;

  const status = post?.status ?? "draft";
  const editable = can("posts.edit") && (isNew || EDITABLE.includes(status));
  const isAuthor = !!post && post.created_by === user?.id;
  const isLastEditor = !!post && post.last_edited_by === user?.id;
  // The two-person rule comes from the server (administrators included; only waived when nobody else could decide).
  const decide = detail.data?.decide;
  const ownWork = decide ? !decide.approve.ok : isAuthor || isLastEditor;
  const canApproveThis = can("posts.approve") && !ownWork;
  const canSignOffThis = can("posts.compliance_signoff") && (decide ? decide.signoff.ok : !(isAuthor || isLastEditor));
  const testMode = appStatus?.publishTestMode === true;
  const pageName = appStatus?.facebook?.pageName || appStatus?.businessName || "Your Page";

  const imageErr = editable ? mediaProblem("image", form.image_url) : null;
  const videoErr = editable ? mediaProblem("video", form.video_url) : null;
  const bothMedia = [form.media, form.image_url.trim(), form.video_url.trim()].filter(Boolean).length > 1;
  const plannedErr = form.planned && !fromBizInput(form.planned) ? "Pick a valid date and time." : null;
  const linkErr = editable ? linkProblem(form.link_url) : null;
  const messageErr = form.message.length > MESSAGE_MAX ? `The post text is too long: ${fmtNum(form.message.length)} characters, and the most is ${fmtNum(MESSAGE_MAX)}. Shorten it to save.` : null;
  const valid = !!form.title.trim() && !!form.message.trim() && !imageErr && !videoErr && !bothMedia && !plannedErr && !linkErr && !messageErr;

  // Matches the server's contentChanged: only these fields send a post back for approval.
  const contentChanged =
    !!post &&
    (form.title.trim() !== post.title ||
      form.message !== post.message ||
      JSON.stringify(splitTags(form.hashtags)) !== JSON.stringify(post.hashtags) ||
      (form.image_url.trim() || null) !== (post.image_url ?? null) ||
      (form.video_url.trim() || null) !== (post.video_url ?? null) ||
      (form.media?.id ?? null) !== (post.media_id ?? null) ||
      JSON.stringify(form.media?.kind === "image" ? form.extra : []) !== JSON.stringify(post.extra_media_ids ?? []) ||
      form.ig_format !== (post.ig_format ?? "feed") ||
      (fullLink(form.link_url) || null) !== (post.link_url ?? null) ||
      JSON.stringify(captionList(form.captions)) !== JSON.stringify(captionList(post.captions)) ||
      [...form.platforms].sort().join() !== [...platformsOf(post)].sort().join());

  const preview = composePreview(form.message, splitTags(form.hashtags));
  // What each ticked platform would say about this post as it stands (the server checks the same rules).
  const ruleMedia = form.media
    ? {
        kind: form.media.kind,
        // The type the server found in the file itself; the name's extension is only a fallback for older uploads.
        mime:
          form.media.mime ??
          (/\.jpe?g$/i.test(form.media.name) ? "image/jpeg" : /\.png$/i.test(form.media.name) ? "image/png" : /\.gif$/i.test(form.media.name) ? "image/gif" : null),
      }
    : form.video_url.trim()
      ? { kind: "video" as const }
      : form.image_url.trim()
        ? { kind: "image" as const }
        : null;
  // Each platform publishes its own caption when it has one (as the server checks it), else the main text.
  const ruleLink = fullLink(form.link_url) || null;
  const platformProblems = Object.fromEntries(
    PLATFORM_KEYS.map((pk) => [pk, platformProblem(pk, { text: toFacebookText(form.captions[pk]?.trim() || preview), link: ruleLink, media: ruleMedia })]),
  ) as Record<PlatformKey, string | null>;
  const publishedOn = (post?.targets ?? []).filter((t) => t.status === "published").map((t) => t.platform);
  /**
   * Platforms where it may already be live (no answer, or interrupted mid-send): nothing is sent there until someone
   * checks the platform and marks what they found (the server skips them too).
   */
  const unsureOn = (post?.targets ?? []).filter((t) => t.status === "failed" && t.uncertain).map((t) => t.platform);
  /** Where Publish now sends it: the post's platforms it isn't on yet, except ones waiting for that check. */
  const toSend = (post ? platformsOf(post) : form.platforms).filter((p) => !publishedOn.includes(p) && !unsureOn.includes(p));
  const videoUrl = form.video_url.trim();
  const imageUrl = form.image_url.trim();
  const schedIso = fromBizInput(schedAt);
  // "Now", fixed while the publish dialog is open so its check doesn't run again on every render.
  const nowIso = confirm === "publish" ? new Date(Math.floor(Date.now() / 600_000) * 600_000).toISOString() : null;
  const compliance = detail.data?.compliance;
  /** Blocking compliance problems without a valid sign-off: approving and scheduling are refused. */
  const complianceBlocked = !!compliance && !compliance.cleared;
  /** Blocking problems no sign-off covers (the server's own check: what actually stops approval). */
  const openIssues = (compliance?.issues ?? []).filter((i) => i.level === "block" && !i.signedOff);
  const signedIssues = (compliance?.issues ?? []).filter((i) => i.level === "block" && i.signedOff);
  /** Why Approve, Schedule, Queue and Publish are off, when the reason is the compliance check or the subtitles. */
  const blockedWhy = !compliance || compliance.cleared ? null : openIssues.length ? "The compliance check blocks it (see above)." : (compliance.pendingText ?? null);

  const canSubmitHere = can("posts.edit") && (isNew || status === "draft" || status === "changes_requested");
  const whyNotValid = !form.title.trim()
    ? "Add a title to save."
    : !form.message.trim()
      ? "Add the post text to save."
      : (messageErr ?? imageErr ?? videoErr ?? (bothMedia ? "Use either an upload, an image link or a video link, not more than one." : plannedErr) ?? linkErr ?? "");
  /** Saves (creating the post if it's new) and sends it for review, in one step. */
  async function submitFromHeader() {
    if (!isNew) {
      await saveThen("submit", {}, "Sent for review");
      return;
    }
    setBusy("submit");
    try {
      const sent = formRef.current;
      const r = await api<{ post: { id: number }; warning?: string }>("/posts", { body: payload() });
      if (r.warning) toast.warn("Saved", r.warning);
      if (formRef.current !== sent && !(await saveTyped(r.post.id))) {
        // What was typed meanwhile didn't save: don't send for review wording the writer hasn't finished.
        setDirty(false);
        dirtyRef.current = false;
        toast.warn("Saved as a draft, without your last few changes", "They were typed while it was saving and couldn't be added. Check the text, then send it for review.");
        nav(`/posts/${r.post.id}`, { replace: true, state: location.state });
        return;
      }
      setDirty(false);
      dirtyRef.current = false;
      try {
        await api(`/posts/${r.post.id}/submit`, { body: {} });
        toast.ok("Sent for review");
      } catch (e) {
        toast.err("Saved as a draft, but couldn't send it for review", (e as Error).message);
      }
      nav(`/posts/${r.post.id}`, { replace: true, state: location.state });
    } catch (e) {
      toast.err("Couldn't save", (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  // The post's workflow: where it is, and the decisions (approve, sign off, schedule…).
  const workflowBoard = post ? (

            <div className="board">
              <p className="label">Where it is</p>
              <Steps steps={["Draft", "Review", "Approved", "Scheduled", "Published"]} current={stepIndex(status)} failed={status === "failed"} vertical />
              {/* While one action runs (approving, scheduling…), the others wait: pressing them meanwhile only gave errors. */}
              <fieldset className="stackv mt24 plain-fieldset" disabled={!!busy} aria-busy={!!busy}>
                {compliance && (compliance.blocking > 0 || compliance.pending) && !["published", "cancelled", "publishing"].includes(status) && (
                  <div className="cc-signoff">
                    {compliance.pending && compliance.pendingText && !openIssues.length && (
                      <Alert tone="warn" icon="clock" title="Waiting for the video's subtitles">
                        {compliance.pendingText}
                      </Alert>
                    )}
                    {compliance.signoff?.valid && signedIssues.length > 0 && (
                      <Alert tone="good" icon="shield" title={`Wording signed off by ${compliance.signoff.byName}`}>
                        {ago(compliance.signoff.at)}: “{compliance.signoff.note}”. Editing the title, text, hashtags, captions or link needs a new sign-off.
                      </Alert>
                    )}
                    {/* The server's own check: what actually stops approval, on each platform the post goes to. */}
                    {openIssues.length > 0 && (
                      <Alert tone="bad" icon="shield" title={`The compliance check blocks approval (${openIssues.length})`}>
                        {compliance.signoff?.valid
                          ? `${compliance.signoff.byName}'s sign-off doesn't cover ${openIssues.length === 1 ? "this problem: it" : "these problems: they"} came up after it (a platform or format changed, or a new rule). Fix ${openIssues.length === 1 ? "it" : "them"}, or it needs another sign-off.`
                          : compliance.signoff
                            ? `${compliance.signoff.byName} signed off an earlier version, but the wording changed since. It needs a new sign-off, or fix the problems.`
                            : "Fix the wording, or the pharmaceutical team can sign it off."}
                        <ul className="cc-list">
                          {openIssues.map((i, n) => (
                            <li key={`${i.rule}-${n}`} className="cc-item">
                              <Tag tone="bad">Must fix</Tag>
                              <span>
                                {i.text}
                                {i.fix && <span className="cc-fix">{i.fix}</span>}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </Alert>
                    )}
                    {openIssues.length > 0 &&
                      canSignOffThis &&
                      (signoffOpen ? (
                        <>
                          <TextArea
                            label="Why this wording is acceptable"
                            value={signoffNote}
                            onChange={(e) => setSignoffNote(e.target.value)}
                            rows={3}
                            maxLength={1000}
                            autoFocus
                            hint="Saved with the post and in the audit log. It covers this exact wording and these problems only."
                          />
                          <div className="row" style={{ justifyContent: "flex-end" }}>
                            <Button variant="quiet" onClick={() => setSignoffOpen(false)}>
                              Cancel
                            </Button>
                            <Button
                              variant="primary"
                              icon="shield"
                              loading={busy === "signoff"}
                              disabled={signoffNote.trim().length < 5 || dirty}
                              onClick={async () => {
                                if (await run("signoff", () => api(`/posts/${id}/compliance-signoff`, { body: { note: signoffNote.trim(), seen: shownAt() } }), "Wording signed off", { seen: true })) {
                                  setSignoffOpen(false);
                                  setSignoffNote("");
                                }
                              }}
                            >
                              Sign off wording
                            </Button>
                          </div>
                        </>
                      ) : (
                        <Button variant="secondary" icon="shield" disabled={dirty} onClick={() => setSignoffOpen(true)}>
                          Sign off as the pharmaceutical team
                        </Button>
                      ))}
                  </div>
                )}
                {openIssues.length > 0 && can("posts.compliance_signoff") && !canSignOffThis && decide?.signoff.reason && (
                  <p className="note mt0">{decide.signoff.reason}</p>
                )}
                {testMode && ["approved", "scheduled", "publishing", "failed"].includes(status) && (
                  <Alert tone="warn" title="Test mode is on">
                    It will be marked published but not sent to any platform.
                  </Alert>
                )}
                {(status === "draft" || status === "changes_requested") && can("posts.edit") && (
                  // On phones the bottom bar has it (not three of the same button).
                  <span className="pe-hide-phone">
                    <Button variant="primary" icon="send" loading={busy === "submit"} disabled={!valid} onClick={() => void saveThen("submit", {}, "Sent for review")}>
                      Send for review
                    </Button>
                  </span>
                )}
                {status === "in_review" &&
                  (canApproveThis ? (
                    <>
                      {decide?.approve.onlyOne && (
                        <p className="note mt0">You're approving your own post because nobody else on the team can approve. Add a second approver on the Users page.</p>
                      )}
                      {post.scheduled_at && new Date(post.scheduled_at).getTime() <= Date.now() && (
                        <Alert tone="warn" title="Its planned time has passed">
                          It was planned for {fmtBiz(post.scheduled_at)}. The time below is the same time on the next day; change it if you like.
                        </Alert>
                      )}
                      <TextField label={`Publish at (${BUSINESS_TZ_LABEL})`} type="datetime-local" value={schedAt} onChange={(e) => setSchedAt(e.target.value)} />
                      <SuggestedTimes selected={schedAt} onPick={setSchedAt} />
                      <ScheduleCheckNote at={schedIso} postId={post.id} allow={allowBlackout} onAllow={setAllowBlackout} />
                      {can("posts.schedule") && (
                        <Button
                          variant="primary"
                          loading={busy === "approve"}
                          disabled={dirty || !schedIso || complianceBlocked}
                          onClick={() => void run("approve", () => api(`/posts/${id}/approve`, { body: { scheduleAt: schedIso, override: allowBlackout, seen: shownAt() } }), "Approved and scheduled", { seen: true })}
                        >
                          Approve and schedule
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        loading={busy === "approve-only"}
                        disabled={dirty || complianceBlocked}
                        onClick={() =>
                          void run("approve-only", async () => {
                            const r = await api<{ queuedAt?: string | null; queueNote?: string | null }>(`/posts/${id}/approve`, { body: { seen: shownAt() } });
                            if (r.queuedAt) toast.ok("Approved and queued", `It goes out ${fmtBiz(r.queuedAt)} (${BUSINESS_TZ_LABEL}).`);
                            // Approved all the same: a note, not an error.
                            else if (r.queueNote) toast.info("Approved", r.queueNote);
                            else toast.ok("Approved", "Schedule it when you're ready.");
                            return r;
                          }, undefined, { seen: true })
                        }
                      >
                        {/* Says what happens: with automatic queueing on, approving also puts it in the queue. */}
                        {autoQueue ? "Approve and add to queue" : "Approve, schedule later"}
                      </Button>
                      <Button variant="secondary" icon="reply" onClick={() => setChangesOpen(true)}>
                        Ask for changes
                      </Button>
                      {dirty && <p className="note mt0">Save your edits first: they'll need another review.</p>}
                      {!dirty && complianceBlocked && blockedWhy && <p className="note mt0">Approving waits: {blockedWhy}</p>}
                    </>
                  ) : (
                    <Alert tone="info" title="Waiting for approval">
                      {can("posts.approve") && ownWork
                        ? (decide?.approve.reason ?? `Someone else has to approve this, because you ${isAuthor ? "wrote it" : "made the latest changes"}.`)
                        : isAuthor
                          ? "A marketing manager will review it. You'll see their comments here."
                          : "Only marketing managers and administrators can approve posts."}
                    </Alert>
                  ))}
                {status === "approved" && can("posts.schedule") && (
                  <>
                    <TextField label={`Publish at (${BUSINESS_TZ_LABEL})`} type="datetime-local" value={schedAt} onChange={(e) => setSchedAt(e.target.value)} />
                      <SuggestedTimes selected={schedAt} onPick={setSchedAt} />
                    <ScheduleCheckNote at={schedIso} postId={post.id} allow={allowBlackout} onAllow={setAllowBlackout} />
                    <Button
                      variant="primary"
                      icon="cal"
                      loading={busy === "schedule"}
                      disabled={!schedIso || complianceBlocked || dirty}
                      onClick={() => void run("schedule", () => api(`/posts/${id}/schedule`, { body: { scheduledAt: schedIso, override: allowBlackout } }), "Scheduled")}
                    >
                      Schedule
                    </Button>
                    <QueueButton postId={post.id} disabled={complianceBlocked || dirty} onBusy={(b) => setBusy(b ? "queue" : null)}
                      onDone={(r) => {
                        ownVersion(r);
                        void detail.reload();
                      }}
                    />
                    <Button variant="secondary" disabled={complianceBlocked || dirty} onClick={() => {
                        setAllowNow(false);
                        setConfirm("publish");
                      }}>
                      Publish now
                    </Button>
                    {dirty && <p className="note mt0">Save your changes first: what's scheduled is the saved version.</p>}
                    {!dirty && complianceBlocked && blockedWhy && <p className="note mt0">Scheduling waits: {blockedWhy}</p>}
                  </>
                )}
                {status === "scheduled" && post.scheduled_at && (
                  <>
                    <Alert tone="info" title={`Publishes ${fmtBiz(post.scheduled_at)} (${BUSINESS_TZ_LABEL})`}>
                      {post.attempts > 0
                        ? `Attempt ${post.attempts} of ${post.max_attempts} failed: ${post.last_error}. Next try ${ago(post.next_attempt_at)}.`
                        : `That's ${ago(post.scheduled_at)}. Approved by ${post.approved_by_name ?? "—"}.`}
                    </Alert>
                    {can("posts.schedule") && (
                      <Button variant="secondary" icon="send" disabled={complianceBlocked || dirty} onClick={() => {
                        setAllowNow(false);
                        setConfirm("publish");
                      }}>
                        Publish now
                      </Button>
                    )}
                    {can("posts.schedule") && !dirty && complianceBlocked && blockedWhy && <p className="note mt0">Publishing now waits: {blockedWhy}</p>}
                  </>
                )}
                {["approved", "scheduled"].includes(status) && can("posts.schedule") && (
                  <div className="pe-minor-actions">
                    {status === "scheduled" && (
                      <Button size="sm" variant="soft" icon="clock" loading={busy === "unschedule"} onClick={() => setConfirm("unschedule")}>
                        Unschedule
                      </Button>
                    )}
                    <Button size="sm" variant="soft" icon="x" loading={busy === "cancel"} onClick={() => setConfirm("cancel")}>
                      Cancel post
                    </Button>
                  </div>
                )}
                {status === "publishing" && (
                  <Alert tone="info" title="Publishing now">
                    Refresh in a moment.{" "}
                    <button type="button" className="btn btn-quiet btn-sm" onClick={() => void detail.reload()}>
                      Refresh
                    </button>
                  </Alert>
                )}
                {status === "failed" && (
                  <>
                    <Alert tone="bad" title={`Didn't publish after ${post.attempts} attempt${post.attempts === 1 ? "" : "s"}`}>
                      {post.last_error}
                      {/* Someone who can't retry it needs to know who can. */}
                      {!can("posts.schedule") && " A marketing manager can try again or cancel it."}
                    </Alert>
                    {can("posts.schedule") && (
                      <>
                        <Button variant="primary" icon="refresh" loading={busy === "retry"} onClick={async () => {
                            // "Retrying now" only when it really is: on a no-post date it first asks (see retryBlackout).
                            setBusy("retry");
                            try {
                              ownVersion(await api(`/posts/${id}/retry`, { body: {} }));
                              toast.ok("Retrying now");
                              await detail.reload();
                            } catch (e) {
                              const ev = blackoutOf(e);
                              if (ev && can("posts.approve")) setRetryBlackout(ev.title);
                              else toast.err("That didn't work", (e as Error).message);
                            } finally {
                              setBusy(null);
                            }
                          }}>
                          Try again
                        </Button>
                        <Button variant="quiet" icon="x" loading={busy === "cancel"} onClick={() => setConfirm("cancel")}>
                          Cancel post
                        </Button>
                      </>
                    )}
                  </>
                )}
                {status === "cancelled" && (
                  <Alert tone="info" title="Cancelled">
                    {publishedOn.length
                      ? `Nothing more will go out, but it's still live on ${platformNames(publishedOn)}. Remove it there if it shouldn't stay up.`
                      : "This post won't be published."}
                  </Alert>
                )}
                {DELETABLE.includes(status) && can("posts.edit") && (
                  <Button variant="quiet" icon="trash" onClick={() => setConfirm("delete")}>
                    {status === "draft" || status === "changes_requested" ? "Delete draft" : "Delete post"}
                  </Button>
                )}
                {!!post.targets?.length && post.targets.some((t) => t.status !== "pending") && (
                  <TargetList
                    targets={post.targets}
                    busy={!!busy}
                    onCheck={
                      can("posts.schedule")
                        ? (pf, action) =>
                            void run(`check-${pf}`, async () => {
                              const r = await api<{ next?: string | null }>(`/posts/${id}/targets/${pf}`, { body: { action } });
                              const name = PLATFORM[pf].short;
                              if (action === "posted") toast.ok("Marked as posted");
                              else if (r.next === "scheduled") toast.ok(`${name} will get it again`, "It goes out with the post's next send, in a minute or at its time.");
                              else if (r.next === "approved") toast.ok(`${name} will get it again`, "It goes out when the post is scheduled again.");
                              else if (r.next === "retry") toast.ok(`${name} is ready to send again`, "Press Try again to send it.");
                              else toast.ok("Noted", `The post isn't on ${name}.`);
                              return r;
                            })
                        : undefined
                    }
                  />
                )}
                {status === "published" && (
                  <>
                    <Alert tone="good" title={`Published ${fmtBiz(post.published_at)} (${BUSINESS_TZ_LABEL})`}>
                      {post.fb_post_id?.startsWith("dryrun_") || post.targets?.some((t) => t.url === null && t.status === "published" && testMode)
                        ? "Test mode: this wasn't really sent to the platforms."
                        : `On ${platformsOf(post).length} platform${platformsOf(post).length === 1 ? "" : "s"}.`}
                    </Alert>
                    {/* A link to the live post on each platform that gave one */}
                    {(post.targets ?? [])
                      .filter((tg) => tg.status === "published" && (tg.url || (tg.platform === "facebook" && detail.data?.stats?.permalink_url)))
                      .map((tg) => (
                        <a key={tg.platform} className="btn btn-secondary" href={(tg.platform === "facebook" && detail.data?.stats?.permalink_url) || tg.url!} target="_blank" rel="noreferrer">
                          View on {PLATFORM[tg.platform].short}
                        </a>
                      ))}
                  </>
                )}
              </fieldset>
            </div>
  ) : null;
  // In review and waiting on this person: the decision comes first, above the preview, not several screens down.

  return (
    <>
      <LeaveGuard
        when={() => dirtyRef.current || subsDirtyRef.current}
        message={subsDirtyRef.current && !dirtyRef.current ? "You've corrected subtitle lines but not saved them. Leave without saving?" : LEAVE_MSG}
        watchSearch={isNew}
      />
      <PageHead
        crumbs={[{ to: back.to, label: back.label }, { label: isNew ? "New post" : post?.title ?? "" }]}
        title={isNew ? "New post" : post?.title}
        sub={
          post ? (
            <span className="row" style={{ gap: 8 }}>
              <StatusTag map={POST_STATUS} value={status} />
              {post.ai_generated && <Tag tone="info">AI draft</Tag>}
              {post.campaign_name && <Tag tone="outline">{post.campaign_name}</Tag>}
              <span className="small muted">
                by {post.created_by_name ?? "—"}
                {post.last_edited_by_name && post.last_edited_by !== post.created_by ? ` · last edited by ${post.last_edited_by_name}` : ""}
              </span>
            </span>
          ) : (
            <>
              Write the post yourself, then send it for approval.
              {can("content.generate") && (
                <>
                  {" "}
                  Want a first draft from your notes? <Link to="/studio">Draft in AI studio</Link>.
                </>
              )}
            </>
          )
        }
        actions={
          editable && (
            // On phones these live in the bar at the bottom instead (one set of buttons, not two).
            <span className={`row ${canSubmitHere || dirty ? "pe-hide-phone" : ""}`} style={{ gap: 8 }}>
              {/* Why saving isn't possible yet, instead of a greyed-out button with no reason. */}
              {!valid && <span className="small muted">{whyNotValid}</span>}
              <Button variant={canSubmitHere ? "secondary" : dirty || isNew ? "primary" : "secondary"} loading={busy === "save"} disabled={!valid || (!dirty && !isNew) || (!!busy && busy !== "save")} onClick={save}>
                {isNew ? "Save draft" : "Save changes"}
              </Button>
              {/* Writers send it for review from here, in one step (saved first), rather than finding the button further down. */}
              {canSubmitHere && (
                <Button variant="primary" icon="send" loading={busy === "submit"} disabled={!valid || !!busy} onClick={() => void submitFromHeader()}>
                  Send for review
                </Button>
              )}
            </span>
          )
        }
      />

      <div className="grid g-side">
        <div className="stackv" style={{ gap: 20 }}>
          {!isNew && post && !can("posts.edit") && (
            <Alert tone="info" title="View only">
              You can read this post but not change it{can("posts.compliance_signoff") ? ". Sign-off and comments are on the right." : "."}
            </Alert>
          )}
          {/* What the reviewer asked for, where the writer works (not only in the history further down). */}
          {status === "changes_requested" &&
            (() => {
              const asked = (detail.data?.reviews ?? []).find((r) => r.decision === "changes_requested"); // newest first
              return asked ? (
                <Alert tone="warn" title={`${asked.user_name ?? "A reviewer"} asked for changes`}>
                  {asked.comment ? `"${asked.comment}"` : "No comment was left."} Edit the post, then press Send for review.
                </Alert>
              ) : null;
            })()}
          {serverChanged && (
            <Alert tone="warn" title="Someone else changed this post">
              {stale ? "Your changes weren't saved, so nothing of theirs was overwritten." : "Your unsaved edits are based on an older version, so they can't be saved over theirs."} Load their
              version to carry on: what you typed stays here to copy.{" "}
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                onClick={() => {
                  // What's in the form now (also anything typed after a refused save), not an older copy.
                  const f = formRef.current;
                  setStale({ ...f, captions: { ...f.captions }, extra: [...f.extra] });
                  discardAndReload();
                }}
              >
                Load their version
              </button>
            </Alert>
          )}
          {stale && !serverChanged && <StaleCopy stale={stale} now={form} campaigns={campaigns.data?.campaigns ?? []} onDone={() => setStale(null)} />}
          {post && RESETS_APPROVAL.includes(status) && dirty && contentChanged && (
            <Alert tone="warn" title="Saving will send this post back for approval">
              {status === "in_review" ? "It's being reviewed as it was." : "It was approved as it was."} Any change to the title, text, hashtags, image, video or link needs approval again.
            </Alert>
          )}
          <div className="board stackv" style={{ gap: 16 }}>
            <TextField
              label="Title"
              value={form.title}
              onChange={set("title")}
              disabled={!editable}
              placeholder="A short name for this post"
              maxLength={200}
              hint={
                form.platforms.includes("youtube") || form.platforms.includes("linkedin")
                  ? "Your team sees it in lists. It's also published: as the YouTube video's title, and as the title of a LinkedIn video or link post."
                  : "Your team sees it in lists. It isn't published on the platforms picked now (YouTube and LinkedIn show it)."
              }
            />
            <BoldField value={form.message} onChange={(v) => set("message")({ target: { value: v } })} disabled={!editable}>
              <TextArea
                label="Post text"
                value={form.message}
                onChange={set("message")}
                disabled={!editable}
                rows={8}
                maxLength={MESSAGE_MAX}
                hint={`${fmtNum(form.message.length)} of ${fmtNum(MESSAGE_MAX)} characters`}
                error={messageErr}
                placeholder="What do you want to say?"
              />
            </BoldField>
            {editable && can("content.generate") && (
              <div className="row" style={{ marginTop: -6 }}>
                <Button
                  size="sm"
                  variant="soft"
                  icon="spark"
                  disabled={!form.message.trim()}
                  onClick={() => {
                    revBase.current = form.message;
                    setRevising(true);
                  }}
                >
                  Revise with Editor Bot
                </Button>
                <span className="note mt0">Checks the text against your standards and suggests a revision.</span>
              </div>
            )}
            {botRevision && post && (
              <RevisionModal
                text={post.message}
                postId={post.id}
                revisionId={botRevision}
                currentText={form.message}
                canApply={editable}
                onAccept={(t) => applyRevision(t)}
                onClose={() => setBotRevision(null)}
              />
            )}
            {revising && (
              <RevisionModal
                text={form.message}
                postId={post?.id ?? null}
                currentText={form.message}
                canApply={editable}
                onAccept={(t) => applyRevision(t)}
                onClose={() => setRevising(false)}
              />
            )}
            <PlatformPicker
              value={form.platforms}
              onChange={(v) => {
                setForm((f) => ({ ...f, platforms: v }));
                setDirty(true);
              }}
              problems={platformProblems}
              locked={publishedOn}
              disabled={!editable}
            />
            <TextField label="Hashtags" optional value={form.hashtags} onChange={set("hashtags")} disabled={!editable} placeholder="#CancerAwareness #GetMeds" hint="Separate with spaces. They're added at the end unless already in the text." />
            {captionList(form.captions).length > 0 && (
              <div className="stackv" style={{ gap: 6 }}>
                <span className="lab-sm">Own caption on some platforms</span>
                <span className="note mt0">These platforms publish their own caption instead of the text and hashtags above. Clear one to use the main text there.</span>
                {captionList(form.captions).map(([pk, text]) => (
                  <div key={pk} className="card soft stackv" style={{ gap: 6 }}>
                    <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                      <b>{PLATFORM[pk as PlatformKey]?.short ?? pk}</b>
                      {editable && (
                        <Button
                          size="sm"
                          variant="quiet"
                          icon="x"
                          onClick={() => {
                            setForm((f) => ({ ...f, captions: Object.fromEntries(Object.entries(f.captions).filter(([k]) => k !== pk)) }));
                            setDirty(true);
                          }}
                        >
                          Use the main text
                        </Button>
                      )}
                    </div>
                    <p className="pre small mt0" style={{ overflowWrap: "anywhere" }}>
                      {toFacebookText(text ?? "")}
                    </p>
                  </div>
                ))}
              </div>
            )}
            {check && (
              <ComplianceCheck
                serverBlocks={!dirty && openIssues.length > 0}
                issues={check.issues}
                onAdd={
                  editable
                    ? (text) => {
                        setForm((f) => ({ ...f, message: `${f.message.trim()}\n\n${text}` }));
                        setDirty(true);
                      }
                    : undefined
                }
              />
            )}
            <MediaUpload
              value={form.media}
              disabled={!editable}
              onSubtitlesDirty={setSubsDirty}
              videoNote={
                ["in_review", "approved", "scheduled", "failed"].includes(status)
                  ? "Changing this video's cover or subtitles sends every post using it back to draft, to be approved again."
                  : null
              }
              onChange={(m) => {
                // An upload replaces any image or video link.
                setForm((f) => ({ ...f, media: m, ...(m ? { image_url: "", video_url: "" } : {}), ...(m?.kind === "image" ? {} : { extra: [] }) }));
                setDirty(true);
              }}
            />
            {form.media?.kind === "image" && (form.platforms.includes("instagram") || form.platforms.includes("facebook") || form.extra.length > 0) && (
              <GalleryPicker
                ids={form.extra}
                disabled={!editable}
                onChange={(extra) => {
                  setForm((f) => ({ ...f, extra }));
                  setDirty(true);
                }}
              />
            )}
            {form.platforms.includes("instagram") && (form.media || form.image_url || form.video_url) && (
              <div className="stackv" style={{ gap: 4 }}>
                <span className="lab-sm">On Instagram, post it as</span>
                <Seg
                  label="Instagram format"
                  value={form.ig_format}
                  onChange={(v) => {
                    setForm((f) => ({ ...f, ig_format: v }));
                    setDirty(true);
                  }}
                  options={[
                    { value: "feed", label: form.extra.length ? "Carousel post" : form.media?.kind === "video" || form.video_url ? "Reel" : "Feed post" },
                    { value: "story", label: "Story (24 hours)" },
                  ]}
                />
                {form.ig_format === "story" && (
                  <span className="note mt0">
                    Stories show the {form.media?.kind === "video" || form.video_url ? "video" : form.extra.length ? "first image" : "image"} only: no caption or hashtags.
                    Put any text in the picture itself.
                  </span>
                )}
              </div>
            )}
            {!form.media && !showLinks && !form.image_url && !form.video_url && editable && (
              <button type="button" className="linkish link-toggle" onClick={() => setShowLinks(true)}>
                Or use a link to an image or video that's already online
              </button>
            )}
            {!form.media && (showLinks || !!form.image_url || !!form.video_url) && (
            <>
            <div className="grid g2">
              <TextField
                label="Image URL"
                optional
                value={form.image_url}
                onChange={set("image_url")}
                disabled={!editable}
                placeholder="https://… (public image link)"
                error={imageErr}
                hint="Posts with an image are published as a photo post."
              />
            </div>
            <TextField
              label="Video URL"
              optional
              value={form.video_url}
              onChange={set("video_url")}
              disabled={!editable}
              placeholder="https://… (direct .mp4, .mov, .m4v or .webm link)"
              error={videoErr}
              hint="Posts with a video are published as a video post. The platforms download it from this link."
            />
            </>
            )}
            <TextField
              label="Link"
              optional
              value={form.link_url}
              onChange={set("link_url")}
              onBlur={() => {
                // "getmeds.ph/promo" becomes "https://getmeds.ph/promo", as it will be saved.
                const full = fullLink(form.link_url);
                if (editable && full !== form.link_url.trim() && !linkProblem(full)) setForm((f) => ({ ...f, link_url: full }));
              }}
              disabled={!editable}
              placeholder="getmeds.ph/promo"
              error={linkErr}
              hint="Shown as a link preview when the post has no image or video. https:// is added for you."
            />
            {bothMedia && (
              <Alert tone={editable ? "bad" : "warn"} title="Use either an image or a video">
                {editable
                  ? "A post can have one image or one video. Remove the upload or clear the links before saving."
                  : "This post has both. The video is what gets published; the image is ignored."}
              </Alert>
            )}
            <TextArea label="Image prompt" optional value={form.image_prompt} onChange={set("image_prompt")} disabled={!editable} rows={2} hint="Kept for the designer; not published." />
            <div className="grid g2">
              <SelectField
                label="Campaign"
                optional
                value={form.campaign_id}
                onChange={set("campaign_id")}
                disabled={!editable}
                options={[{ value: "", label: "None" }, ...(campaigns.data?.campaigns ?? []).map((c) => ({ value: c.id, label: c.name }))]}
              />
              {status !== "scheduled" && (
                <TextField
                  label={`Planned time (${BUSINESS_TZ_LABEL})`}
                  optional
                  type="datetime-local"
                  value={form.planned}
                  onChange={set("planned")}
                  disabled={!editable}
                  error={plannedErr}
                  hint="Places it on the calendar. Publishing needs approval and scheduling."
                />
              )}
            </div>
            {editable && status !== "scheduled" && (
              <SuggestedTimes
                selected={form.planned}
                onPick={(v) => {
                  setForm((f) => ({ ...f, planned: v }));
                  setDirty(true);
                }}
              />
            )}
            {editable && status !== "scheduled" && (
              <ScheduleCheckNote at={fromBizInput(form.planned)} postId={post?.id} platforms={form.platforms} text={`${form.title}\n${preview}`} />
            )}
          </div>
        </div>

        {/* ---- Side panel: live preview, then the workflow ---- */}
        {/* On narrow screens the side column comes after the form, except a decision waiting on you, which comes first. */}
        <aside className="stackv pe-aside" style={{ gap: 16 }}>
          {/* "Where it is" (and any decision) always comes first, for every role, so the column reads the same way. */}
          <div className="pe-first">{workflowBoard}</div>
          <div>
            <p className="label">Preview{form.platforms.includes("facebook") ? " (as on Facebook)" : ""}</p>
            <div className="card soft">
              <div className="row" style={{ gap: 10 }}>
                <Avatar name={pageName} size="sm" />
                <div>
                  <b style={{ fontSize: 13.5 }}>{pageName}</b>
                  <div className="sub">{post?.scheduled_at ? `${fmtBiz(post.scheduled_at)} (${BUSINESS_TZ_LABEL})` : "Not scheduled"} · 🌐</div>
                </div>
              </div>
              <p className="pre" style={{ margin: "12px 0", fontSize: 14, overflowWrap: "anywhere" }}>
                {preview || <span className="muted">Your text appears here.</span>}
              </p>
              {form.media ? (
                <MediaPreview media={form.media} />
              ) : videoUrl ? (
                !mediaProblem("video", videoUrl) && !videoBroken ? (
                  <video className="pe-video" src={videoUrl} controls preload="metadata" onError={() => setVideoBroken(true)} />
                ) : (
                  <div className="pe-video-ph">
                    <Icon name="alert" />
                    <div>
                      <b>Video</b>
                      <span>{videoBroken ? "The preview couldn't load this video. Check the link opens the file directly." : "Add a direct video file link to preview it."}</span>
                      <a href={videoUrl} target="_blank" rel="noreferrer">
                        {videoUrl}
                      </a>
                    </div>
                  </div>
                )
              ) : imageUrl ? (
                <img src={imageUrl} alt="" style={{ width: "100%", borderRadius: 12, border: "1px solid var(--rule)" }} onError={(e) => ((e.target as HTMLImageElement).style.display = "none")} />
              ) : form.link_url ? (
                <div className="code" style={{ display: "block", padding: 10, overflowWrap: "anywhere", whiteSpace: "normal" }}>
                  {form.link_url}
                </div>
              ) : null}
              {videoUrl && imageUrl && <p className="note">Only the video is shown: a post can't have both.</p>}
            </div>
          </div>
          {post && (
            <PostBotsCard
              postId={post.id}
              version={String(post.updated_at)}
              onReview={
                editable && can("content.generate")
                  ? (rid) => {
                      revBase.current = post.message;
                      setBotRevision(rid);
                    }
                  : undefined
              }
              onStatus={() => void detail.reload()}
            />
          )}
          {post && (
            <ScheduleTools
              post={post}
              onChanged={(r) => {
                // Our own change: the version it made (if any) isn't "someone else changed this post".
                ownVersion(r);
                void detail.reload();
              }}
            />
          )}


          {(() => {
            // Each platform's own numbers, labelled: Facebook's from the Page sync, the others from their own platforms.
            const fb = detail.data?.stats ?? null;
            const others = (detail.data?.platformStats ?? []).filter((x) => !(fb && x.platform === "facebook"));
            const none = publishedOn.filter((pk) => !(pk === "facebook" && fb) && !others.some((o) => o.platform === pk));
            if (!fb && !others.length && !none.length) return null;
            const fact = (label: string, v: number | null | undefined) =>
              v == null ? null : (
                <div key={label}>
                  <small>{label}</small>
                  <b>{fmtNum(v)}</b>
                </div>
              );
            return (
              <div className="board">
                <p className="label">Performance</p>
                {fb && (
                  <>
                    <p className="lab-sm">Facebook</p>
                    <div className="facts" style={{ borderTop: 0, marginTop: 0, paddingTop: 0 }}>
                      {fact("Reach", fb.reach)}
                      {fact("Reactions", fb.reactions)}
                      {fact("Comments", fb.comments)}
                      {fact("Shares", fb.shares)}
                      {fact("Clicks", fb.clicks)}
                      {fact("Views", fb.impressions)}
                    </div>
                    <p className="note">Synced {ago(fb.updated_at)}</p>
                  </>
                )}
                {others.map((o) => (
                  <div key={o.platform}>
                    <p className="lab-sm">{PLATFORM[o.platform]?.short ?? o.platform}</p>
                    <div className="facts" style={{ borderTop: 0, marginTop: 0, paddingTop: 0 }}>
                      {fact("Views", o.views)}
                      {fact("Reach", o.reach)}
                      {fact("Likes", o.likes)}
                      {fact("Comments", o.comments)}
                      {fact("Shares", o.shares)}
                      {fact("Saves", o.saves)}
                      {fact("Clicks", o.clicks)}
                    </div>
                    <p className="note">Synced {ago(o.fetched_at)}</p>
                  </div>
                ))}
                {none.length > 0 && (
                  <p className="note">
                    No numbers yet for {platformNames(none)}. They're read with the analytics sync{testMode ? " (posts made in Test mode have none)" : ""}.
                  </p>
                )}
              </div>
            );
          })()}

          {!!detail.data?.links?.length && (
            <div className="board">
              <p className="label">Link clicks</p>
              <div className="lk-list">
                {detail.data.links.map((l) => (
                  <div key={l.code} className="lk-row">
                    <div>
                      <b>{PLATFORM[l.platform]?.short ?? l.platform}</b>
                      <div className="lk-url">
                        <a href={l.short_url} target="_blank" rel="noreferrer">
                          {l.short_url.replace(/^https?:\/\//, "")}
                        </a>{" "}
                        → {l.original_url.replace(/^https?:\/\//, "")}
                      </div>
                    </div>
                    <div className="lk-n">
                      <b>{fmtNum(l.clicks)}</b> click{l.clicks === 1 ? "" : "s"}
                      <div className="sub">
                        {fmtNum(l.visitors)} people{l.inquiries ? ` · ${l.inquiries} inquir${l.inquiries === 1 ? "y" : "ies"}` : ""}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              <p className="note">Clicks on the tracked links in this post. Link-preview robots aren't counted.</p>
            </div>
          )}

          {post && (
            <div className="board">
              <p className="label">Review history</p>
              <div className="row" style={{ gap: 8, alignItems: "flex-end" }}>
                <div className="grow">
                  <TextField label="Comment" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Leave a note for the team" maxLength={1000} />
                </div>
                <Button disabled={!comment.trim()} loading={busy === "comment"} onClick={() => void addComment()}>
                  Add
                </Button>
              </div>
              <ol className="timeline">
                {detail.data?.reviews.map((r) => (
                  <li key={r.id}>
                    <span className="ico">
                      <Icon name={r.decision === "approved" ? "check" : r.decision === "changes_requested" ? "alert" : r.decision === "scheduled" ? "cal" : "msg"} />
                    </span>
                    <div>
                      <b>{DECISION[r.decision] ?? r.decision}</b>
                      <div className="meta" style={{ whiteSpace: "pre-line" }}>
                        {r.user_name}
                        {r.comment ? ` · ${r.decision === "scheduled" && !isNaN(Date.parse(r.comment)) ? `for ${fmtBiz(r.comment)} (${BUSINESS_TZ_LABEL})` : r.comment}` : ""}
                      </div>
                    </div>
                    <time>{ago(r.created_at)}</time>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {post && detail.data && detail.data.logs.length > 0 && (
            <div className="board">
              <p className="label">Publishing attempts</p>
              <ol className="timeline">
                {detail.data.logs.map((l) => (
                  <li key={l.id}>
                    <span className="ico">
                      <Icon name={l.status === "success" || l.status === "dry_run" ? "check" : l.status === "retry_scheduled" ? "refresh" : "alert"} />
                    </span>
                    <div>
                      <b>Attempt {l.attempt}</b>
                      <div className="meta">{l.status === "dry_run" ? l.message || "Test mode: not sent" : l.message}</div>
                    </div>
                    <time>{fmtDate(l.created_at, true)}</time>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </aside>
      </div>
      {/* After the form (keyboard and screen readers reach it after the fields); fixed at the bottom on phones. */}
      {/* Phones: Save and Send for review stay at hand at the bottom while editing (the header is far up). */}
      {editable && (dirty || canSubmitHere) && (
        <div className="pe-phone-bar">
          {/* Why the buttons are off (the header's reason is hidden on phones). */}
          {!valid && (
            <span className="small muted pe-bar-why" role="status">
              {whyNotValid}
            </span>
          )}
          <Button variant={canSubmitHere ? "secondary" : "primary"} loading={busy === "save"} disabled={!valid || (!dirty && !isNew) || (!!busy && busy !== "save")} onClick={save}>
            {isNew ? "Save draft" : "Save changes"}
          </Button>
          {canSubmitHere && (
            <Button variant="primary" icon="send" loading={busy === "submit"} disabled={!valid || !!busy} onClick={() => void submitFromHeader()}>
              Send for review
            </Button>
          )}
        </div>
      )}

      {changesOpen && (
        <Modal
          title="Ask for changes"
          onClose={() => setChangesOpen(false)}
          actions={
            <>
              <Button variant="quiet" onClick={() => setChangesOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={changesText.trim().length < 3}
                loading={busy === "changes"}
                onClick={async () => {
                  if (await run("changes", () => api(`/posts/${id}/request-changes`, { body: { comment: changesText } }), "Sent back to the author")) {
                    setChangesOpen(false);
                    setChangesText("");
                  }
                }}
              >
                Send back
              </Button>
            </>
          }
        >
          <TextArea label="What needs to change?" value={changesText} onChange={(e) => setChangesText(e.target.value)} rows={4} autoFocus maxLength={1000} />
        </Modal>
      )}
      {confirm === "delete" && (
        <ConfirmModal
          title={`Delete “${post?.title}”?`}
          confirmLabel={status === "draft" || status === "changes_requested" ? "Delete draft" : "Delete post"}
          busy={busy === "delete"}
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            const ok = await run(
              "delete",
              async () => {
                await api(`/posts/${id}`, { method: "DELETE" });
              },
              "Post deleted",
              { reload: false },
            );
            if (ok) {
              setDirty(false);
              dirtyRef.current = false;
              setConfirm(null);
              nav(back.to);
            }
          }}
        />
      )}
      {confirm === "cancel" && (
        <ConfirmModal
          title={`Cancel “${post?.title}”?`}
          warning={
            publishedOn.length
              ? `It's already live on ${platformNames(publishedOn)}. Cancelling stops the other platforms, but doesn't take it down from ${publishedOn.length === 1 ? "that one" : "those"}: remove it there yourself if it shouldn't stay up.`
              : "It won't be published. To publish it later it would have to be written and approved again."
          }
          confirmLabel="Cancel post"
          cancelLabel="Keep it"
          busy={busy === "cancel"}
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            const live = publishedOn.length ? `It's still live on ${platformNames(publishedOn)}: remove it there if it shouldn't stay up.` : undefined;
            if (
              await run("cancel", async () => {
                const r = await api(`/posts/${id}/cancel`, { body: {} });
                if (live) toast.warn("Cancelled: nothing more will go out", live);
                else toast.ok("Cancelled", "This post won't be published.");
                return r;
              })
            )
              setConfirm(null);
          }}
        />
      )}
      {confirm === "unschedule" && (
        <Modal
          title="Unschedule this post?"
          onClose={() => setConfirm(null)}
          actions={
            <>
              <Button variant="quiet" onClick={() => setConfirm(null)}>
                Keep it scheduled
              </Button>
              <Button
                variant="primary"
                loading={busy === "unschedule"}
                onClick={async () => {
                  if (await run("unschedule", () => api(`/posts/${id}/unschedule`, { body: {} }), "Unscheduled")) setConfirm(null);
                }}
              >
                Unschedule
              </Button>
            </>
          }
        >
          <p className="muted mt0">
            It stays approved but won't go out{post?.scheduled_at ? ` on ${fmtBiz(post.scheduled_at)} (${BUSINESS_TZ_LABEL})` : ""}. You can schedule it again any time.
          </p>
        </Modal>
      )}
      {retryBlackout && (
        <ConfirmModal
          title="Today is a no-post date"
          warning={`${retryBlackout}: posts aren't meant to go out today. Send this one anyway?`}
          confirmLabel="Send it anyway"
          cancelLabel="Keep it held"
          busy={busy === "retry"}
          onClose={() => setRetryBlackout(null)}
          onConfirm={async () => {
            if (await run("retry", () => api(`/posts/${id}/retry`, { body: { override: true } }), "Retrying now")) setRetryBlackout(null);
          }}
        />
      )}
      {confirm === "publish" && (
        <Modal
          title={testMode ? "Publish now (Test mode)?" : `Publish to ${platformNames(toSend)} now?`}
          onClose={() => setConfirm(null)}
          actions={
            <>
              <Button variant="quiet" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={busy === "publish-now"}
                onClick={async () => {
                  if (await run("publish-now", () => api(`/posts/${id}/publish-now`, { body: { override: allowNow } }), testMode ? "Will be marked published within a minute (Test mode)" : "Publishing within a minute")) setConfirm(null);
                }}
              >
                Publish now
              </Button>
            </>
          }
        >
          {post && <ScheduleCheckNote at={nowIso} postId={post.id} allow={allowNow} onAllow={setAllowNow} />}
          {testMode ? (
            <Alert tone="warn" title="Test mode is on">
              It will be marked published on {platformNames(toSend)}, but nothing is sent.
            </Alert>
          ) : (
            <p className="muted mt0">
              It goes out on {platformNames(toSend)}
              {toSend.includes("facebook") && pageName !== "Your Page" ? ` (Facebook Page: ${pageName})` : ""} within the next minute, exactly as approved.
              {publishedOn.length > 0 && ` It's already on ${platformNames(publishedOn)}, so it isn't sent there again.`}
            </p>
          )}
          {unsureOn.length > 0 && (
            <p className="muted">
              {platformNames(unsureOn)} {unsureOn.length > 1 ? "wait" : "waits"} until someone checks whether it went out there (see “Where it is”).
            </p>
          )}
        </Modal>
      )}
    </>
  );
}

/**
 * The live compliance check while writing (a hint on the text as typed): blocking problems first, each with how to fix
 * it. serverBlocks: the saved post's own check (each platform, captions, subtitles) still blocks it, so never "Passes".
 */
function ComplianceCheck({ issues, onAdd, serverBlocks }: { issues: ComplianceIssue[]; onAdd?: (text: string) => void; serverBlocks?: boolean }) {
  const blocking = issues.filter((i) => i.level === "block").length;
  if (!issues.length)
    return serverBlocks ? (
      <Alert tone="warn" icon="shield" title="The text looks fine, but the post is still blocked">
        The full check also looks at each platform's caption, the Instagram format and the video's subtitles. See what blocks it under “Where it is”.
      </Alert>
    ) : (
      <Alert tone="good" title="The text passes the compliance check">
        No banned words, medical claims, restricted medicines or missing disclaimers found.
      </Alert>
    );
  return (
    <Alert
      tone={blocking ? "bad" : "warn"}
      icon="shield"
      title={
        blocking
          ? `Compliance check: ${blocking} problem${blocking === 1 ? "" : "s"} block${blocking === 1 ? "s" : ""} approval`
          : `Compliance check: ${issues.length} thing${issues.length === 1 ? "" : "s"} for the reviewer to check`
      }
    >
      {blocking > 0 && <span>Fix these before it can be approved, or ask the pharmaceutical team to sign the wording off.</span>}
      <ul className="cc-list">
        {issues.map((i, n) => (
          <li key={`${i.rule}-${n}`} className="cc-item">
            <Tag tone={i.level === "block" ? "bad" : "warn"}>{i.level === "block" ? "Must fix" : "Check"}</Tag>
            <span>
              {i.text}
              {i.fix && <span className="cc-fix">{i.fix}</span>}
              {i.add && onAdd && (
                <button type="button" className="btn btn-quiet btn-sm" onClick={() => onAdd(i.add!)}>
                  Add it
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
    </Alert>
  );
}

/**
 * What this person had typed when their save was refused (someone else saved first): every field they can copy back
 * into the post (title, text, hashtags, link, each platform's caption), and the media they had picked, as a note. So
 * are the choices they had made that differ from the post now (`now`): platforms, planned time, campaign, Instagram format.
 */
function StaleCopy({ stale, now, campaigns, onDone }: { stale: Form; now: Form; campaigns: { id: number; name: string }[]; onDone: () => void }) {
  const toast = useToast();
  const copy = (text: string) =>
    void navigator.clipboard.writeText(text).then(
      () => toast.ok("Copied"),
      () => toast.err("Couldn't copy", "Select the text and copy it yourself."),
    );
  const fields: { label: string; value: string; rows?: number }[] = [
    { label: "title", value: stale.title },
    { label: "text", value: stale.message, rows: 5 },
    { label: "hashtags", value: stale.hashtags },
    { label: "link", value: stale.link_url },
    ...PLATFORM_KEYS.filter((p) => stale.captions[p]?.trim()).map((p) => ({ label: `${PLATFORM[p].label} caption`, value: stale.captions[p]!, rows: 3 })),
  ].filter((f) => f.value.trim());
  const media = [
    stale.media ? `${stale.media.kind === "video" ? "Video" : "Image"}: ${stale.media.name}` : "",
    stale.extra.length ? `${stale.extra.length} more image${stale.extra.length === 1 ? "" : "s"}` : "",
    stale.image_url.trim() ? `Image link: ${stale.image_url.trim()}` : "",
    stale.video_url.trim() ? `Video link: ${stale.video_url.trim()}` : "",
  ].filter(Boolean);
  const plannedAt = fromBizInput(stale.planned);
  const campaign = campaigns.find((c) => String(c.id) === stale.campaign_id)?.name ?? (stale.campaign_id ? `campaign ${stale.campaign_id}` : "");
  const choices = [
    [...stale.platforms].sort().join() !== [...now.platforms].sort().join() ? `platforms: ${stale.platforms.map((p) => PLATFORM[p].label).join(", ")}` : "",
    stale.planned !== now.planned ? `planned time: ${plannedAt ? fmtBiz(plannedAt) : "none"}` : "",
    stale.campaign_id !== now.campaign_id ? `campaign: ${campaign || "none"}` : "",
    stale.ig_format !== now.ig_format && stale.platforms.includes("instagram") ? `Instagram: ${stale.ig_format === "story" ? "Story" : "feed post"}` : "",
  ].filter(Boolean);
  return (
    <div className="board stackv" style={{ gap: 8 }}>
      <p className="muted mt0">Your changes (not saved). Copy what you need into the post above.</p>
      {fields.map((f) => (
        <div key={f.label} className="stackv" style={{ gap: 4 }}>
          {f.rows ? <TextArea label={`Your ${f.label}`} value={f.value} readOnly rows={f.rows} /> : <TextField label={`Your ${f.label}`} value={f.value} readOnly />}
          <div className="row">
            <Button size="sm" variant="soft" onClick={() => copy(f.value)}>
              Copy {f.label}
            </Button>
          </div>
        </div>
      ))}
      {media.length > 0 && <p className="note mt0">Media you had picked: {media.join(", ")}. Pick it again above if you still want it.</p>}
      {choices.length > 0 && <p className="note mt0">You had also picked {choices.join("; ")}. Set them again above if you still want them.</p>}
      <div className="row" style={{ gap: 8 }}>
        <Button size="sm" variant="quiet" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

/** Two saved versions of a post are the same (the database keeps microseconds, the page milliseconds). */
function sameTime(a: string, b: string) {
  return Math.abs(new Date(a).getTime() - new Date(b).getTime()) <= 2;
}
