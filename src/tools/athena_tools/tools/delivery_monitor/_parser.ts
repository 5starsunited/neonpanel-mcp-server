/**
 * TypeScript port of clickhouse_etl/etl/delivery_monitor/producer/parser.py.
 *
 * Used only by delivery_monitor_run_check to classify an ad-hoc snapshot right
 * away. Scheduled signals are always built by the Python worker. Both parsers
 * are pinned to the same golden set (tests/fixtures/delivery_monitor_golden_messages.json,
 * a copy of etl/delivery_monitor/fixtures/golden_messages.json): change both together.
 */
import type { Tier } from './_common';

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

const OUT_OF_STOCK = /currently unavailable|no featured offers? available/i;
const BACKORDER =
  /usually ships within|temporarily out of stock|available to ship in|ships? in \d+\s*(?:to|-)\s*\d+\s*(?:days|weeks|months)|pre-?order/i;
const SAME_DAY = /same[- ]day|\btoday\b|overnight/gi;
const TOMORROW = /\btomorrow\b/gi;
const MONTH_NAMES: Array<[number, string[]]> = [
  [1, ['jan', 'january']],
  [2, ['feb', 'february']],
  [3, ['mar', 'march']],
  [4, ['apr', 'april']],
  [5, ['may']],
  [6, ['jun', 'june']],
  [7, ['jul', 'july']],
  [8, ['aug', 'august']],
  [9, ['sep', 'sept', 'september']],
  [10, ['oct', 'october']],
  [11, ['nov', 'november']],
  [12, ['dec', 'december']],
];
const MONTHS = new Map<string, number>(MONTH_NAMES.flatMap(([n, names]) => names.map((name) => [name, n] as [string, number])));
const MONTH_ALT = Array.from(MONTHS.keys()).sort((a, b) => b.length - a.length).join('|');
const MONTH_DAY = new RegExp(`\\b(${MONTH_ALT})\\.?\\s+(\\d{1,2})\\b`, 'gi');
const MONTH_DAY_AT = new RegExp(`^(${MONTH_ALT})\\.?\\s+(\\d{1,2})\\b`, 'i');
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const WEEKDAY = new RegExp(`\\b(${WEEKDAYS.join('|')})\\b`, 'gi');
const FASTEST_SPLIT = /\.\s*or\b|\bor fastest\b|\bfastest delivery\b|\bprime members get\b/i;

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

function promises(text: string, captureDate: string): number[] {
  const found: Array<[number, number]> = [];
  for (const m of text.matchAll(SAME_DAY)) found.push([m.index ?? 0, 0]);
  for (const m of text.matchAll(TOMORROW)) found.push([m.index ?? 0, 1]);
  const dateSpans: Array<[number, number]> = [];
  for (const m of text.matchAll(MONTH_DAY)) {
    const t = resolveMonthDay(MONTHS.get(m[1].toLowerCase()) ?? 0, Number(m[2]), captureDate);
    if (t !== null) {
      const start = m.index ?? 0;
      found.push([start, daysBetween(captureDate, t)]);
      dateSpans.push([start - 12, start + m[0].length]);
    }
  }
  for (const m of text.matchAll(WEEKDAY)) {
    const start = m.index ?? 0;
    if (dateSpans.some(([lo, hi]) => lo <= start && start <= hi)) continue;
    const end = start + m[0].length;
    if (MONTH_DAY_AT.test(text.slice(end + 1)) || MONTH_DAY_AT.test(text.slice(end + 2))) continue;
    const target = WEEKDAYS.indexOf(m[1].toLowerCase());
    const delta = (target - weekdayOf(captureDate) + 7) % 7;
    found.push([start, delta > 0 ? delta : 7]);
  }
  found.sort((a, b) => a[0] - b[0]);
  return found.map(([, days]) => days);
}

export function parseMessageDays(message: string, captureDate: string): { standard: number | null; fastest: number | null } {
  if (!message) return { standard: null, fastest: null };
  const split = FASTEST_SPLIT.exec(message);
  const head = split ? message.slice(0, split.index) : message;
  const all = promises(message, captureDate);
  if (all.length === 0) return { standard: null, fastest: null };
  const headDays = promises(head, captureDate);
  return { standard: headDays.length > 0 ? headDays[0] : all[0], fastest: Math.min(...all) };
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
  options: { cutoffs?: Cutoffs; expectedSeller?: string; taskOk?: boolean } = {},
): Classification {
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
  if (offers.length === 0 || (!main && OUT_OF_STOCK.test(allText))) return build('OUT_OF_STOCK');
  if (main && OUT_OF_STOCK.test(main.message)) return build('OUT_OF_STOCK');
  if (!main || (expected && !isExpected)) return build('NO_BUYBOX');
  if (BACKORDER.test(main.message)) return build('BACKORDER');

  let { standard, fastest } = parseMessageDays(main.message, captureDate);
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
