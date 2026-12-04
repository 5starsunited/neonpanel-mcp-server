/**
 * TypeScript port of clickhouse_etl/etl/delivery_monitor/producer/parser.py.
 *
 * Used only by delivery_monitor_run_check to classify an ad-hoc snapshot right
 * away. Scheduled signals are always built by the Python worker. Both parsers
 * are pinned to the same golden set (tests/fixtures/delivery_monitor_golden_messages.json,
 * a copy of etl/delivery_monitor/fixtures/golden_messages.json): change both together.
 *
 * Every Amazon marketplace: the result's language_code picks the word lists in _markets.ts
 * (the language the task was posted with is the fallback), English is tried second.
 */
import type { Tier } from './_common';
import { ENGLISH, iterDates, lexiconFor, weekdayIndex, type Lexicon } from './_markets';

export type Cutoffs = { one_day_max_days: number; two_day_max_days: number; standard_max_days: number };
export const DEFAULT_CUTOFFS: Cutoffs = { one_day_max_days: 1, two_day_max_days: 2, standard_max_days: 5 };

export const DEFAULT_TIER_SIGNALS: Record<Tier, string> = {
  SAME_DAY: 'green',
  ONE_DAY: 'green',
  TWO_DAY: 'yellow',
  STANDARD: 'yellow',
  SLOW: 'red',
  BACKORDER: 'red',
  NO_BUYBOX: 'red',
  OUT_OF_STOCK: 'red',
  UNKNOWN: 'grey',
};

export type Classification = {
  tier: Tier;
  days_to_delivery_fastest: number | null;
  days_to_delivery_standard: number | null;
  delivery_message: string;
  /** Buy-box offer's delivery_message / fastest_delivery_message exactly as DataForSEO returned them. */
  delivery_message_raw: string;
  fastest_delivery_message_raw: string;
  buybox_seller: string;
  is_expected_seller: boolean | null;
  buybox_price: number | null;
  offer_count: number;
  used_offer_count: number;
  parse_confidence: number;
  captured_at: string | null;
  check_url: string;
};

const DAY_MS = 86_400_000;

function utcDate(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

function daysBetween(fromIso: string, to: number): number {
  return Math.round((to - utcDate(fromIso)) / DAY_MS);
}

/** Monday = 0, like Python's date.weekday(). */
function weekdayOf(iso: string): number {
  return (new Date(utcDate(iso)).getUTCDay() + 6) % 7;
}

function resolveMonthDay(month: number, day: number, captureDate: string): number | null {
  const year = Number(captureDate.slice(0, 4));
  const make = (y: number) => {
    const t = Date.UTC(y, month - 1, day);
    const d = new Date(t);
    return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? t : null;
  };
  let candidate = make(year);
  if (candidate === null) return null;
  if ((utcDate(captureDate) - candidate) / DAY_MS > 31) candidate = make(year + 1);
  return candidate;
}

function promises(text: string, captureDate: string, lex: Lexicon): number[] {
  const found: Array<[number, number]> = [];
  for (const m of text.matchAll(lex.sameDay)) found.push([m.index ?? 0, 0]);
  for (const m of text.matchAll(lex.tomorrow)) found.push([m.index ?? 0, 1]);
  const dateSpans: Array<[number, number]> = [];
  const taken: Array<[number, number]> = [];
  const dates = iterDates(lex, text).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]);
  for (const [start, end, month, day] of dates) {
    // Unknown month, or overlaps a date already read.
    if (!month || taken.some(([a, b]) => a < end && start < b)) continue;
    const t = resolveMonthDay(month, day, captureDate);
    if (t === null) continue;
    taken.push([start, end]);
    found.push([start, daysBetween(captureDate, t)]);
    dateSpans.push([start - 12, end + 4]);
  }
  for (const m of text.matchAll(lex.weekday)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    // A weekday next to an explicit date was already counted by the date.
    if (dateSpans.some(([lo, hi]) => lo <= start && start <= hi)) continue;
    if (taken.some(([s]) => end <= s && s <= end + 4)) continue;
    const target = weekdayIndex(lex, m[1]);
    if (target < 0) continue;
    const delta = (target - weekdayOf(captureDate) + 7) % 7;
    found.push([start, delta > 0 ? delta : 7]);
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return found.map(([, days]) => days);
}

/** The language's word lists, then English (a marketplace can serve English text). */
function lexicons(language?: string | null): Lexicon[] {
  const lex = lexiconFor(language);
  return lex === ENGLISH ? [lex] : [lex, ENGLISH];
}

export function parseMessageDays(
  message: string,
  captureDate: string,
  language?: string | null,
): { standard: number | null; fastest: number | null } {
  if (!message) return { standard: null, fastest: null };
  for (const lex of lexicons(language)) {
    const all = promises(message, captureDate, lex);
    if (all.length === 0) continue;
    const split = lex.fastestSplit.exec(message);
    const head = split ? message.slice(0, split.index) : message;
    const headDays = promises(head, captureDate, lex);
    return { standard: headDays.length > 0 ? headDays[0] : all[0], fastest: Math.min(...all) };
  }
  return { standard: null, fastest: null };
}

export function isOutOfStock(message: string, language?: string | null): boolean {
  return lexicons(language).some((lex) => lex.outOfStock.test(message));
}

export function isBackorder(message: string, language?: string | null): boolean {
  return lexicons(language).some((lex) => lex.backorder.test(message));
}

export function tierForDays(days: number, cutoffs: Cutoffs): Tier {
  if (days <= 0) return 'SAME_DAY';
  if (days <= cutoffs.one_day_max_days) return 'ONE_DAY';
  if (days <= cutoffs.two_day_max_days) return 'TWO_DAY';
  if (days <= cutoffs.standard_max_days) return 'STANDARD';
  return 'SLOW';
}

type Json = Record<string, any>;

function numOf(value: unknown): number | null {
  const v = value && typeof value === 'object' ? (value as Json).current ?? (value as Json).value : value;
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function dateOnly(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
}

function messageOf(info: Json): string {
  const parts: string[] = [];
  for (const key of ['delivery_message', 'fastest_delivery_message']) {
    const v = info?.[key];
    if (typeof v === 'string' && v.trim() && !parts.includes(v.trim())) parts.push(v.trim());
  }
  return parts.join(' ');
}

function rawText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** One dm_offers row per seller offer (same fields as the Python worker's extract_offers). */
export type OfferRow = {
  offer_rank: number;
  is_main_offer: number;
  seller_name: string;
  condition: string;
  price: number | null;
  currency: string;
  delivery_date: string | null;
  fastest_date_from: string | null;
  fastest_date_to: string | null;
  delivery_message: string;
  delivery_message_raw: string;
  fastest_delivery_message_raw: string;
  delivery_price: number | null;
  is_prime_eligible: number;
};

export function extractOffers(result: Json | null | undefined): OfferRow[] {
  if (!result) return [];
  const out: OfferRow[] = [];
  (result.items ?? []).forEach((item: Json, i: number) => {
    const type = String(item?.type ?? '');
    if (!type.startsWith('amazon_seller')) return;
    const info: Json = item.delivery_info ?? {};
    const message = messageOf(info);
    out.push({
      offer_rank: Number(item.rank_absolute ?? item.rank_group ?? i + 1),
      is_main_offer: type === 'amazon_seller_main_item' ? 1 : 0,
      seller_name: String(item.seller_name ?? ''),
      condition: String(item.condition ?? ''),
      price: numOf(item.price),
      currency: item.price && typeof item.price === 'object' ? String(item.price.currency ?? '') : '',
      delivery_date: dateOnly(info.delivery_date_from),
      fastest_date_from: typeof info.fastest_delivery_date_from === 'string' ? info.fastest_delivery_date_from : null,
      fastest_date_to: typeof info.fastest_delivery_date_to === 'string' ? info.fastest_delivery_date_to : null,
      delivery_message: message,
      delivery_message_raw: rawText(info.delivery_message),
      fastest_delivery_message_raw: rawText(info.fastest_delivery_message),
      delivery_price: numOf(info.delivery_price),
      is_prime_eligible: /\bprime\b/i.test(message) || info.fastest_delivery_date_from ? 1 : 0,
    });
  });
  return out;
}

export function classify(
  result: Json | null | undefined,
  captureDate: string,
  options: { cutoffs?: Cutoffs; expectedSeller?: string; taskOk?: boolean; language?: string | null } = {},
): Classification {
  const language = (typeof result?.language_code === 'string' && result.language_code) || options.language || null;
  const cutoffs = options.cutoffs ?? DEFAULT_CUTOFFS;
  const expected = (options.expectedSeller ?? '').trim();
  const taskOk = options.taskOk ?? true;
  const items: Json[] = taskOk && result ? (result.items ?? []).filter((i: Json) => String(i?.type ?? '').startsWith('amazon_seller')) : [];
  const offers = items.map((i) => ({
    main: i.type === 'amazon_seller_main_item',
    seller: String(i.seller_name ?? ''),
    condition: String(i.condition ?? ''),
    price: numOf(i.price),
    message: messageOf(i.delivery_info ?? {}),
    messageRaw: rawText(i.delivery_info?.delivery_message),
    fastestRaw: rawText(i.delivery_info?.fastest_delivery_message),
    deliveryFrom: dateOnly(i.delivery_info?.delivery_date_from),
    fastestFrom: dateOnly(i.delivery_info?.fastest_delivery_date_from),
  }));
  const main = offers.find((o) => o.main);
  const used = offers.filter((o) => !['', 'new'].includes(o.condition.trim().toLowerCase())).length;
  let isExpected: boolean | null = null;
  if (expected && main) {
    const a = main.seller.trim().toLowerCase();
    const b = expected.toLowerCase();
    isExpected = Boolean(a) && (a === b || a.includes(b));
  }

  const build = (tier: Tier, std: number | null = null, fast: number | null = null, confidence = 1): Classification => ({
    tier,
    days_to_delivery_fastest: fast,
    days_to_delivery_standard: std,
    delivery_message: main?.message ?? '',
    delivery_message_raw: main?.messageRaw ?? '',
    fastest_delivery_message_raw: main?.fastestRaw ?? '',
    buybox_seller: main?.seller ?? '',
    is_expected_seller: isExpected,
    buybox_price: main?.price ?? null,
    offer_count: offers.length,
    used_offer_count: used,
    parse_confidence: confidence,
    captured_at: typeof result?.datetime === 'string' ? result.datetime : null,
    check_url: String(result?.check_url ?? ''),
  });

  if (!taskOk || !result) return build('UNKNOWN', null, null, 0);
  const allText = offers.map((o) => o.message).join(' ');
  if (offers.length === 0 || (!main && isOutOfStock(allText, language))) return build('OUT_OF_STOCK');
  if (main && isOutOfStock(main.message, language)) return build('OUT_OF_STOCK');
  if (!main || (expected && !isExpected)) return build('NO_BUYBOX');
  if (isBackorder(main.message, language)) return build('BACKORDER');

  let { standard, fastest } = parseMessageDays(main.message, captureDate, language);
  let confidence = 1;
  if (fastest === null) {
    standard = main.deliveryFrom ? daysBetween(captureDate, utcDate(main.deliveryFrom)) : null;
    fastest = main.fastestFrom ? daysBetween(captureDate, utcDate(main.fastestFrom)) : standard;
    confidence = 0.6;
  }
  if (fastest === null) return build('UNKNOWN', null, null, 0);
  return build(tierForDays(fastest, cutoffs), standard, fastest, confidence);
}

export function signalFor(tier: Tier, tierSignals: Partial<Record<Tier, string>>): string {
  const signal = tierSignals[tier] ?? DEFAULT_TIER_SIGNALS[tier];
  return tier === 'UNKNOWN' && signal === 'red' ? 'grey' : signal;
}
