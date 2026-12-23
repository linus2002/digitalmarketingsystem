import { createHash } from "node:crypto";
import type { BrandSettings } from "../lib/settings.js";

// Rules that keep content and conversations safe. Keyword rules always run;
// the local AI may *add* review flags, but can never remove one a rule set.

export const INQUIRY_CATEGORIES = [
  "product_availability",
  "pricing_quote",
  "prescription",
  "medical_question",
  "regulatory_import",
  "shipping_logistics",
  "order_status",
  "privacy_request",
  "general",
] as const;
export type InquiryCategory = (typeof INQUIRY_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<InquiryCategory, string> = {
  product_availability: "Availability",
  pricing_quote: "Price or quote",
  prescription: "Prescription",
  medical_question: "Medical question",
  regulatory_import: "Regulatory / import",
  shipping_logistics: "Shipping",
  order_status: "Order status",
  privacy_request: "Privacy request",
  general: "General",
};

/** Categories that always go to the pharmaceutical team before anyone replies. */
export const REVIEW_CATEGORIES: InquiryCategory[] = ["prescription", "medical_question", "regulatory_import", "product_availability"];

const RULES: { category: InquiryCategory; pattern: RegExp }[] = [
  { category: "privacy_request", pattern: /\b(delete my (data|details|info)|remove my (data|details)|erase|gdpr|data privacy|forget me)\b/i },
  {
    category: "medical_question",
    pattern:
      /\b(dose|dosage|dosing|how (much|many) (should|to) take|side ?effects?|symptoms?|diagnos\w*|is it safe|interact\w*|pregnan\w*|stage [1-4iv]+|my (doctor|oncologist) said|should i (take|stop|start)|treatment plan|chemo cycle|instead of)\b/i,
  },
  // Filipino and Taglish: medicine, dose, side effects, pregnancy, symptoms, "can I take it", sickness.
  {
    category: "medical_question",
    pattern:
      /\b(gamot|dosis|ilang (beses|tablet|tableta|mg)|epekto|side effect|buntis|nagpapasuso|sintomas|pwede (ba|po ba)( ko)? (inumin|uminom|itake)|iinumin|masama ba|sakit (ko|ng)|may sakit)\b/i,
  },
  // Medicine names by their usual endings (metformin, atorvastatin, losartan, amoxicillin, omeprazole, ...): a comment
  // naming a medicine is for the pharmaceutical team, whatever else it asks.
  {
    category: "medical_question",
    pattern:
      /\b\w{2,}(formin|statin|pril|sartan|olol|dipine|cillin|mycin|floxacin|cycline|prazole|tidine|azepam|zolam|oxetine|pramine|gliptin|glitazone|mab|nib|vir|semide|thiazide|parin|xaban|profen|coxib|tadine|lukast|sone|olone|nazole)\b/i,
  },
  { category: "prescription", pattern: /\b(reseta|resita|nireseta|niresetahan|may reseta|walang reseta|doktor|duktor)\b/i },
  { category: "prescription", pattern: /\b(prescription|prescribed|rx\b|doctor'?s? (note|order)|without (a )?prescription|refill)\b/i },
  {
    category: "regulatory_import",
    pattern: /\b(import|customs|permit|fda|ema|regulator\w*|registered|registration|approv\w+ in|legal (to|in)|license|licence|compassionate use|named patient)\b/i,
  },
  { category: "product_availability", pattern: /\b(available|availability|in stock|stock|supply|source|do you (have|carry|sell)|can you get|where (can|to) (i )?(buy|get)|meron (ba|po ba|kayo)|mayroon (ba|po ba|kayo)|may stock|saan (makakabili|mabibili|bibili))\b/i },
  { category: "pricing_quote", pattern: /\b(price|cost|how much|hm|magkano|presyo|quote|quotation|discount|payment|pay)\b/i },
  { category: "shipping_logistics", pattern: /\b(ship|shipping|deliver\w*|courier|cold chain|tracking)\b/i },
  { category: "order_status", pattern: /\b(order (status|number)|my order|where is my)\b/i },
];

const URGENT = /\b(urgent|emergency|asap|immediately|today|running out|ran out|last dose)\b/i;

export interface Classification {
  category: InquiryCategory;
  matched: InquiryCategory[];
  needsReview: boolean;
  reviewReasons: string[];
  priority: "normal" | "high";
}

export function classifyInquiry(text: string): Classification {
  const matched = RULES.filter((r) => r.pattern.test(text)).map((r) => r.category);
  const category = matched[0] ?? "general";
  const reviewReasons = [...new Set(matched.filter((c) => REVIEW_CATEGORIES.includes(c)))].map((c) => CATEGORY_LABELS[c]);
  return {
    category,
    matched,
    needsReview: reviewReasons.length > 0,
    reviewReasons,
    priority: URGENT.test(text) ? "high" : "normal",
  };
}

// ---------------------------------------------------------------- compliance check for posts

/**
 * One problem the compliance check found. "block" stops approval until it's fixed or the pharmaceutical team signs
 * the post off; "warn" is for the reviewer to judge. `match` is the wording that triggered it, `add` a missing
 * disclaimer the editor can add with one click.
 */
export interface ComplianceIssue {
  rule: string;
  level: "block" | "warn";
  text: string;
  match?: string;
  fix?: string;
  add?: string;
}

type ComplianceBrand = Pick<BrandSettings, "bannedPhrases" | "requiredDisclaimer"> & Partial<Pick<BrandSettings, "restrictedMedicines" | "topicDisclaimers">>;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole word or phrase, any case; also works for phrases that start or end with a symbol ("100%", "#1"). */
const found = (text: string, phrase: string) => text.match(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(phrase.trim())}(?![\\p{L}\\p{N}])`, "iu"))?.[0] ?? null;
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
/** Lower-case letters and digits only: "#Vitamin_C" -> "vitaminc". */
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/** The words run together in a hashtag, by their capitals and digits: "#HIVAwarenessPH2024" -> HIV, Awareness, PH, 2024. */
const tagWords = (tag: string) => (tag.replace(/^#/, "").match(/\p{Lu}+(?=\p{Lu}\p{Ll})|\p{Lu}?\p{Ll}+|\p{Lu}+|\p{N}+/gu) ?? []).map((w) => w.toLowerCase());

/**
 * A topic, restricted medicine or banned term from the brand rules in the text: as a whole word or phrase (found), and
 * also where people run words together. Returns the words that matched, to quote in the issue ("#VitaminC",
 * "multivitamins"), or null.
 *  - In a hashtag ("#VitaminC", "#SupplementSale", "#KeytrudaPH", "#CancerAwarenessMonth"): a term of 6 letters or more
 *    anywhere in it; a shorter one only as one of its words ("#FightCOVID", "#HIVAwareness", "#CureCancer"), so "cure"
 *    isn't found in "#Secure" nor "heal" in "#HealthyLiving".
 *  - At the start of a longer word ("multivitamins" for "multivitamin", "supplements"): terms of 5 letters or more, so
 *    "heal" isn't found in "healthy".
 * Terms with symbols ("100%", "#1") are matched as written only.
 */
function foundTerm(text: string, term: string): string | null {
  const whole = found(text, term);
  if (whole) return whole;
  const t = squash(term);
  if (!t || !/^[\p{L}\p{N}][\p{L}\p{N}\s'’-]*$/u.test(term.trim())) return null;
  for (const tag of text.match(/#[\p{L}\p{N}_]+/gu) ?? []) {
    const words = tagWords(tag);
    if (t.length >= 6 ? squash(tag).includes(t) : words.some((w) => w === t || (t.length >= 4 && (w === `${t}s` || w === `${t}es`)))) return tag;
    // A short phrase over several of the tag's words ("flu shot" in "#FluShotDrive"): it must start at one of them.
    if (t.length < 6 && /\s/.test(term.trim())) {
      let at = 0;
      const sq = squash(tag);
      for (const w of words) {
        if (sq.startsWith(t, at)) return tag;
        at += w.length;
      }
    }
  }
  if (t.length >= 5 && !/\s/.test(term.trim())) {
    const m = text.match(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(term.trim())}[\\p{L}]+`, "iu"));
    if (m) return m[0];
  }
  return null;
}

const CLAIM_EFFECT = /\b(promising results|clinically proven|proven to|breakthrough|highly effective|more effective|life[- ]saving|shown to (improve|extend|reduce|cure|work))\b/i;
const CLAIM_TREAT =
  /\b(treats?|heals?|prevents?|eliminates?|reverses?|kills?|stops?|fights?) (cancer|tumou?rs?|diabetes|hypertension|infections?|the virus|covid|diseases?|illness(es)?)\b/i;
const CLAIM_SAFE = /\b(100% safe|completely safe|totally safe|perfectly safe|safe for everyone|harmless|without (any )?side effects|no side effects)(?![\p{L}\p{N}])/iu;
const DOSING = /\b(dose|dosage|\d+ ?mg|take \d)\b/i;
const PRESSURE = /\b(buy now|order now|limited time|act fast|don'?t wait|don'?t miss out|while supplies last|last chance|hurry)\b/i;
const STAT = /\b\d{1,3}(\.\d+)?% (success|effective|effectiveness|survival|response|cure|recovery)\b/i;
const COMPARE = /\b(better than|better prices?|more effective than|stronger than|safer than|cheaper than|number one|the best)\b|#1(?!\d)/i;
const TESTIMONIAL = /\b(i was cured|it cured|worked for me|my (mother|mom|father|dad|wife|husband|son|daughter|friend|patient) (got better|recovered|was cured|is cured|is cancer[- ]free))\b/i;
const BEFORE_AFTER = /\bbefore (and|&|\/) after\b/i;
const FDA = /\bfda[- ]approved\b/i;
const DRUG = /\b[a-z]{4,}(?:mab|nib|ciclib|parib|platin|taxel|rubicin|lisib|leucel)\b/gi;

/** Small capital letters ("fancy text" generators) and the plain letters they stand for. */
const SMALL_CAPS: Record<string, string> = {
  "\u1D00": "a", "\u0299": "b", "\u1D04": "c", "\u1D05": "d", "\u1D07": "e", "\uA730": "f", "\u0262": "g", "\u029C": "h",
  "\u026A": "i", "\u1D0A": "j", "\u1D0B": "k", "\u029F": "l", "\u1D0D": "m", "\u0274": "n", "\u1D0F": "o", "\u1D18": "p",
  "\u01EB": "q", "\u0280": "r", "\uA731": "s", "\u1D1B": "t", "\u1D1C": "u", "\u1D20": "v", "\u1D21": "w", "\u028F": "y",
  "\u1D22": "z",
};
const SMALL_CAPS_RE = new RegExp(`[${Object.keys(SMALL_CAPS).join("")}]`, "gu");

/**
 * The words as a reader sees them: **bold** markers taken off, styled Unicode letters (𝗯𝗼𝗹𝗱, 𝘪𝘵𝘢𝘭𝘪𝘤, ｆｕｌｌｗｉｄｔｈ,
 * as bold text is published, and sᴍᴀʟʟ ᴄᴀᴘs) folded back to plain ones, and combining marks (u̲n̲d̲e̲r̲l̲i̲n̲e̲) and
 * invisible characters removed. So neither bold text nor pasted fancy letters can hide a word from the compliance check,
 * or keep a disclaimer from counting. Only for checking: the text that's stored and published never changes.
 */
export function plainText(text: string): string {
  return (
    text
      .normalize("NFKC")
      // Combining marks left after NFKC (u̲n̲d̲e̲r̲l̲i̲n̲e̲d̲, s̶t̶r̶u̶c̶k̶, U+034F, variation selectors) and invisible format
      // characters (zero-width spaces and joiners, U+180E, U+2061–2064, soft hyphens). Accented letters (é, ñ) are
      // single characters after NFKC, so they stay as they are.
      .replace(/[\p{Mn}\p{Cf}]/gu, "")
      // sᴍᴀʟʟ ᴄᴀᴘɪᴛᴀʟs, which NFKC leaves alone.
      .replace(SMALL_CAPS_RE, (c) => SMALL_CAPS[c] ?? c)
      .replace(/\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g, "$1")
  );
}

/**
 * A word or phrase from the brand rules, folded the same way as the text it's looked for in ("½ price", "Brand™", "…",
 * "℞" would otherwise never match the folded text). "" when nothing is left.
 */
const brandTerm = (s: string) => plainText(s).trim();

/** The topic disclaimers this text needs (its topic is mentioned), whether or not the text already carries them. */
export function topicDisclaimersFor(text: string, brand: ComplianceBrand): { topic: string; text: string }[] {
  text = plainText(text);
  const out: { topic: string; text: string }[] = [];
  for (const d of brand.topicDisclaimers ?? []) {
    const topic = d.when.map((w) => (brandTerm(w) ? foundTerm(text, brandTerm(w)) : null)).find(Boolean);
    if (topic && d.text.trim()) out.push({ topic, text: d.text.trim() });
  }
  return out;
}

/**
 * Checks post wording against the brand rules and the usual rules for advertising medicines to the public.
 * Pass everything that gets published (title, caption with hashtags). `brandDisclaimer: false` skips the
 * brand-disclaimer check, for callers that report it themselves. Checked on the plain words (see plainText).
 */
export function checkCompliance(text: string, brand: ComplianceBrand, opts: { brandDisclaimer?: boolean } = {}): ComplianceIssue[] {
  text = plainText(text);
  const out: ComplianceIssue[] = [];
  const push = (i: ComplianceIssue) => {
    // A missing topic disclaimer is its own problem whatever else caught the same word: one per disclaimer required.
    if (i.rule === "topic_disclaimer") {
      if (!out.some((o) => o.rule === i.rule && o.match?.toLowerCase() === i.match?.toLowerCase() && o.add === i.add)) out.push(i);
      return;
    }
    // The same words caught by two rules (a banned phrase that is also a claim): one issue, the stricter one.
    if (i.match) {
      const n = out.findIndex((o) => o.rule !== "topic_disclaimer" && o.match?.toLowerCase() === i.match!.toLowerCase());
      if (n >= 0) {
        if (out[n].level === "warn" && i.level === "block") out[n] = i;
        return;
      }
    }
    if (!i.match && out.some((o) => o.rule === i.rule)) return;
    out.push(i);
  };
  const hit = (re: RegExp) => text.match(re)?.[0] ?? null;

  for (const phrase of brand.bannedPhrases) {
    if (!brandTerm(phrase)) continue;
    const m = foundTerm(text, brandTerm(phrase));
    if (m) push({ rule: "banned", level: "block", match: m, text: `Uses "${m}", which the brand guidelines don't allow.`, fix: "Remove it or say it another way." });
  }
  const restricted = new Set<string>();
  for (const name of brand.restrictedMedicines ?? []) {
    if (!brandTerm(name)) continue;
    const m = foundTerm(text, brandTerm(name));
    if (!m) continue;
    restricted.add(m.toLowerCase());
    restricted.add(brandTerm(name).toLowerCase());
    push({
      rule: "restricted",
      level: "block",
      match: m,
      text: `Names ${m}, which is on the restricted medicines list. Promoting it to the public may not be allowed.`,
      fix: "Take the name out, or ask the pharmaceutical team to sign the post off.",
    });
  }
  let m = hit(CLAIM_EFFECT);
  if (m)
    push({ rule: "claim", level: "block", match: m, text: `Makes an effectiveness claim ("${m}"). Claims about medicines need approved, sourced wording.`, fix: "Remove it, or ask the pharmaceutical team to sign off the exact wording." });
  m = hit(CLAIM_TREAT);
  if (m)
    push({ rule: "treat", level: "block", match: m, text: `Says something treats or prevents a disease ("${m}"). That's a medical claim.`, fix: "Talk about access and support instead, and encourage people to see their doctor." });
  m = hit(CLAIM_SAFE);
  if (m) push({ rule: "safety", level: "block", match: m, text: `Promises safety ("${m}"). Every medicine can have side effects.`, fix: "Remove it." });
  m = hit(STAT);
  if (m) push({ rule: "stat", level: "warn", match: m, text: `Quotes an effectiveness figure ("${m}").`, fix: "Add the source (the study or the regulator), or remove it." });
  m = hit(DOSING);
  if (m) push({ rule: "dosing", level: "warn", match: m, text: `Mentions dosing ("${m}"). Dosing advice belongs with a doctor or pharmacist.`, fix: "Remove it, or have the pharmaceutical team check it." });
  m = hit(PRESSURE);
  if (m) push({ rule: "pressure", level: "warn", match: m, text: `Uses pressure wording ("${m}"), which isn't appropriate for medicines.`, fix: 'Use a calm call to action, like "Message us to ask about availability".' });
  m = hit(COMPARE);
  if (m) push({ rule: "compare", level: "warn", match: m, text: `Compares or ranks ("${m}"). Comparative claims need evidence.`, fix: "Remove it, or add the source." });
  m = hit(TESTIMONIAL);
  if (m) push({ rule: "testimonial", level: "warn", match: m, text: `Reads like a patient testimonial ("${m}"). Personal results can't be shown as typical.`, fix: "Remove it, or have the pharmaceutical team check it." });
  m = hit(BEFORE_AFTER);
  if (m) push({ rule: "before_after", level: "warn", match: m, text: "Uses a before-and-after comparison, which isn't allowed for medicines.", fix: "Remove it." });
  m = hit(FDA);
  if (m)
    push({ rule: "fda", level: "warn", match: m, text: `Says "${m}". Make sure the product is registered for this use in the country you post to.`, fix: "Check the registration, and add the registration number if your regulator asks for it." });
  const drugs = [...new Set((text.match(DRUG) ?? []).filter((d) => !restricted.has(d.toLowerCase())))];
  if (drugs.length)
    push({
      rule: "medicine",
      level: "warn",
      match: drugs[0],
      text: `Names what looks like a prescription medicine (${drugs.join(", ")}). Promoting prescription medicines to the public may not be allowed.`,
      fix: "Check with the pharmaceutical team. Add it to the restricted medicines list in Settings to make this a blocking rule.",
    });
  else if (/\bour (product|medicine|drug)s?\b/i.test(text))
    push({ rule: "medicine", level: "warn", text: "Promotes a product. Promoting prescription medicines to the public may not be allowed.", fix: "Check with the pharmaceutical team first." });

  const t = norm(text);
  for (const d of brand.topicDisclaimers ?? []) {
    const topic = d.when.map((w) => (brandTerm(w) ? foundTerm(text, brandTerm(w)) : null)).find(Boolean);
    if (topic && d.text.trim() && !t.includes(norm(plainText(d.text))))
      push({ rule: "topic_disclaimer", level: "block", match: topic, text: `Mentions "${topic}", so it must carry: "${d.text.trim()}"`, add: d.text.trim() });
  }
  if (opts.brandDisclaimer !== false && brand.requiredDisclaimer.trim() && !t.includes(norm(plainText(brand.requiredDisclaimer))))
    push({ rule: "disclaimer", level: "warn", text: "The brand disclaimer isn't in this post.", add: brand.requiredDisclaimer.trim() });

  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === "block" ? -1 : 1));
}

/** Fingerprint of the wording a compliance sign-off covers. Any change to it needs a new sign-off. */
export function complianceSig(post: { title?: unknown; message?: unknown; hashtags?: unknown; link_url?: unknown; captions?: unknown }, subtitles = ""): string {
  const parts: unknown[] = [post.title ?? "", post.message ?? "", post.hashtags ?? [], post.link_url ?? null];
  // Each platform's own caption is signed off too (left out when there are none, so older sign-offs stay valid).
  const own = post.captions && typeof post.captions === "object" ? Object.entries(post.captions as Record<string, string>).filter(([, v]) => v?.trim()).sort() : [];
  if (own.length) parts.push(own);
  // The video's burned-in subtitles too (left out when there are none): a new video or new subtitles need a new sign-off.
  if (subtitles.trim()) parts.push({ subtitles: subtitles.trim() });
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Opt-out: a short whole-message keyword ("STOP", "unsubscribe", "please stop"), or a clear phrase anywhere in the
// message ("please stop messaging me", "unsubscribe me"). Phrases need an object ("me"/"us") or a messaging verb,
// so ordinary sentences like "I want to stop smoking" or "should I stop taking it" don't count.
export const OPT_OUT =
  /^\s*(please\s+)?(stop|unsubscribe|opt[ -]?out|stop messaging( me)?|don'?t message me)(\s+please)?\s*[.!]*\s*$|\b(stop (messaging|texting|contacting|sending (me )?messages( to me)?|emailing|calling) (me|us)\b|unsubscribe me\b|opt me out\b|(do not|don'?t) (message|contact|text|email) (me|us)( again| anymore| any more)?\b|no more messages\b|remove me from (your|this|the) (list|messages|mailing list)\b)/i;
export const DELETE_REQUEST = /^\s*(delete|delete my (data|details|info))\s*[.!]*\s*$/i;
export const HUMAN_REQUEST = /\b(human|real person|agent|talk to (someone|a person)|pharmacist)\b/i;
export const YES = /^\s*(yes|y|yeah|yep|ok|okay|i agree|agree|sure|oo|opo)\b/i;
export const NO = /^\s*(no|n|nope|no thanks|don'?t|hindi)\b/i;

const EMAIL_IN_TEXT = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/gi;
/*
 * Phone numbers by their shape, not just "a run of digits", so promos, opening hours, codes and dates aren't read as
 * phones (and masked or flagged). Counted:
 *   "0917 123 4567", "09171234567", "0917-123-4567", "0917 1234 567",   Philippine mobiles, with or without the 0
 *   "+63 917 123 4567", "917 123 4567", "9171234567"
 *   "(02) 8123-4567", "032 234 5678"                                      landlines with an area code
 *   "8123-4567", "8123 4567"                                              local landlines
 *   "+44 20 7946 0958", "+1 (555) 123-4567"                               international, with + and a country code
 *   "639171234567"                                                        a Philippine mobile with 63 and no +
 *   "call 1234567890", "Viber: 4412345678901"                              any run of 10 to 13 digits after a phone cue
 * Several in a row count each ("09171234567/09187654321", "…, …"), and so does a hashtag ("#09171234567").
 * Not counted: "11.11-12.12" (a sale), "8.00-22.00" / "8:00-22:00" (hours), "100 200 300", "FR-4000001234567" (a
 * registration code: letters before it), "2024-2025-2026" and "2024-2025" (years), "20251215" (a date), "100 mg",
 * "Order #12345678901" / "tracking 1234567890123" (a long number with no phone shape or cue: order and tracking
 * numbers), "getmeds.ph/orders/12345678901" (in a web address's path).
 */
// Not after a letter, digit, "_", ".", "-", nor a "/" that follows anything but a digit or a space (a web address's
// path); "09171234567/09187654321" still counts both.
const PHONE_BEFORE = String.raw`(?<![\p{L}\p{N}_.\-])(?<![^\d\s]/)(?<!^/)`;
/** Words that say a number is a phone number: "call 1234567890", "Viber no. 1234567890", "contact us at …". */
const PHONE_CUE = String.raw`(?<![\p{L}\p{N}])(?:tel|telephone|phone|call|text|txt|sms|mobile|cell|cp|viber|whats?app|contact)(?:\s+(?:us|me|at|on|via|no\.?|number|num|nos?\.?|#))*\s*[:#.\-]?\s*`;
const PHONE_AFTER = String.raw`(?![\p{L}\p{N}_]|[.:\-]\d)`;
const PHONE_SHAPES = [
  String.raw`(?:\+?\(?63\)?[\s.\-]?|\(?0)?9\d{2}\)?(?:[\s.\-]?\d){7}`, // PH mobile: 09xx / +639xx / 9xx, 7 digits in any grouping
  String.raw`\+\d{1,3}(?:[\s.\-]?\(?\d{1,4}\)?){1,4}[\s.\-]?\d{2,4}`, // international: +CC …
  String.raw`(?:\(0?\d{1,4}\)|0\d{1,3})[\s\-]?\d{3,4}[\s\-]?\d{4}`, // landline with area code
  String.raw`[2-9]\d{2,3}[\s\-]\d{4}`, // local landline
  String.raw`(?<=${PHONE_CUE})\d{10,13}`, // any other long run of digits, after a phone cue
];
const PHONE_IN_TEXT = new RegExp(`${PHONE_BEFORE}(?:${PHONE_SHAPES.join("|")})${PHONE_AFTER}`, "giu");
const digitCount = (v: string) => v.replace(/\D/g, "").length;
/** A phone-shaped match that really is one: 7 to 15 digits, not a run of years ("2024-2025") or round numbers. */
function isPhone(m: string): boolean {
  const d = digitCount(m);
  if (d < 7 || d > 15) return false;
  const groups = m.match(/\d+/g) ?? [];
  if (groups.every((g) => /^(19|20)\d\d$/.test(g))) return false;
  if (groups.length === 2 && /^(19|20)\d\d$/.test(groups[0]) && !m.trim().startsWith("+")) return false; // "2024-0001"
  if (groups.length > 1 && groups.every((g) => Number(g) % 100 === 0)) return false; // "2000 3000"
  return true;
}

/** True when the text contains something that looks like an email address or phone number. */
export function hasContactData(text: string | null | undefined): boolean {
  if (!text) return false;
  return (text.match(EMAIL_IN_TEXT)?.length ?? 0) > 0 || (text.match(PHONE_IN_TEXT) ?? []).some(isPhone);
}

/** Replaces email addresses and phone numbers in free text (for masking, and before text goes to the AI). */
export function redactContactData(text: string, replacer: { email?: (v: string) => string; phone?: (v: string) => string } = {}): string {
  return text
    .replace(EMAIL_IN_TEXT, (m) => (replacer.email ? replacer.email(m) : "[email removed]"))
    .replace(PHONE_IN_TEXT, (m) => (isPhone(m) ? (replacer.phone ? replacer.phone(m) : "[phone removed]") : m));
}

// ---------------------------------------------------------------- staying on the brief (AI-written posts)

/**
 * Health conditions a small model tends to bring in from the brand audience ("cancer and specialty medicines") or the
 * style examples, even when the post is about sunscreen. Each entry: the label shown, and the stems that count as it.
 */
const CONDITIONS: { label: string; stems: string[] }[] = [
  { label: "cancer", stems: ["cancer", "oncolog", "tumor", "tumour", "chemo"] },
  { label: "diabetes", stems: ["diabet"] },
  { label: "hypertension", stems: ["hypertens"] },
  { label: "COVID", stems: ["covid", "coronavirus"] },
  { label: "asthma", stems: ["asthma"] },
  { label: "dengue", stems: ["dengue"] },
  { label: "heart disease", stems: ["heart disease", "cardiac"] },
  { label: "kidney disease", stems: ["kidney", "dialysis"] },
  { label: "HIV", stems: ["hiv"] },
  { label: "tuberculosis", stems: ["tubercul"] },
  { label: "arthritis", stems: ["arthrit"] },
  { label: "depression", stems: ["depressi"] },
  { label: "Alzheimer's", stems: ["alzheimer", "dementia"] },
  { label: "pneumonia", stems: ["pneumonia"] },
  { label: "cholesterol", stems: ["cholesterol"] },
];
/**
 * A stem counts at the start of a word ("cancers", not "archive" for "hiv"). Hashtags run words together
 * ("#NatlCancerPreventionDay"), so inside one a stem counts anywhere, except very short stems, which must start it.
 */
function hasStem(text: string, stem: string): boolean {
  const lower = text.toLowerCase();
  if (/\s/.test(stem)) return lower.includes(stem);
  const short = stem.length <= 3;
  return (lower.match(/#?[\p{L}\p{N}_]+/gu) ?? []).some((w) =>
    w.startsWith("#") ? (short ? squash(w).startsWith(stem) : squash(w).includes(stem)) : short ? w === stem : w.startsWith(stem),
  );
}

/** Conditions named in `text` (caption, hashtag, keyword) that the brief and title never mention. */
export function offBriefConditions(text: string, brief: string): string[] {
  return CONDITIONS.filter((c) => c.stems.some((s) => hasStem(text, s)) && !c.stems.some((s) => hasStem(brief, s))).map((c) => c.label);
}

// "National Cancer Prevention Day", "World Health Week", "Breast Cancer Awareness Month".
const OBSERVANCE = /\b(?:(?:national|world|international|global)\s+(?:[\p{L}'’-]+\s+){0,5}?(?:day|week|month)|(?:[\p{L}'’-]+\s+){1,4}awareness\s+(?:day|week|month))\b/giu;

/** Named days, weeks and months in `text` that aren't in the brief: small models invent these. */
export function offBriefObservances(text: string, brief: string): string[] {
  const b = squash(brief);
  return [...new Set((text.match(OBSERVANCE) ?? []).map((m) => m.trim()))].filter((m) => !b.includes(squash(m)));
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

/** Words (or hashtags) that are almost the brand name but not quite: "GetMedz" for "GetMeds". */
export function brandMisspellings(text: string, brandName: string): string[] {
  const target = squash(brandName);
  if (target.length < 4) return [];
  const limit = target.length > 8 ? 2 : 1;
  const out = new Set<string>();
  for (const word of text.match(/[#@]?[\p{L}\p{N}]+/gu) ?? []) {
    const w = squash(word);
    if (w === target || Math.abs(w.length - target.length) > limit) continue;
    if (editDistance(w, target) <= limit) out.add(word.replace(/^[#@]/, ""));
  }
  return [...out];
}

/** Puts the brand name back where the AI misspelled it (keeps a leading # or @). */
export function fixBrandName(text: string, brandName: string): string {
  const wrong = brandMisspellings(text, brandName);
  if (!wrong.length || /\s/.test(brandName.trim())) return text;
  const name = brandName.trim();
  // "\\p" in a template string, so the RegExp gets \p{L} (a plain "\p" would become just "p" and lose the word edges).
  return wrong.reduce((t, w) => t.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(w)}(?![\\p{L}\\p{N}])`, "gu"), name), text);
}

/**
 * Takes hashtags out of AI-written caption text (the publisher appends the hashtag list). Tags at the end of a line
 * are removed; a tag inside a sentence ("Use #HealthTips for more") becomes plain words ("Use health tips for more"),
 * so the sentence still reads. A line left dangling on a colon ("Use these search terms:") is dropped.
 */
export function stripInlineHashtags(text: string): string {
  const words = (tag: string) => tag.slice(1).replace(/_/g, " ").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").toLowerCase();
  return text
    .split("\n")
    .map((line) => {
      const kept = line.replace(/(?:\s*#[\p{L}\p{N}_]+)+[\s.]*$/u, "");
      // A last sentence that only introduced the removed tags ("Use these search terms to find more:") goes too.
      const cut = kept !== line ? kept.replace(/(^|[.!?]\s+)[^.!?]*:\s*$/u, "$1") : kept;
      return cut.replace(/#[\p{L}\p{N}_]+/gu, (t) => words(t)).replace(/[ \t]+$/, "");
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Emojis that don't belong on a pharmacy's health posts: alcohol, tobacco, weapons, gambling.
const OFF_BRAND_EMOJI = /[\u{1F37A}\u{1F37B}\u{1F377}\u{1F378}\u{1F379}\u{1F942}\u{1F943}\u{1F37E}\u{1F6AC}\u{1F52B}\u{1F4A3}\u{1F52A}\u{1F3B0}\u{1F3B2}]/gu;

/** Off-brand emojis in the text (🍺, 🥂, 🚬…). */
export const offBrandEmojis = (text: string): string[] => [...new Set(text.match(OFF_BRAND_EMOJI) ?? [])];

/** Removes off-brand emojis, tidying the space they leave. */
export const removeOffBrandEmojis = (text: string): string => text.replace(new RegExp(`[ \t]?(?:${OFF_BRAND_EMOJI.source})`, "gu"), "");
