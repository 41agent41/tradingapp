/**
 * TradingView webhook alerts: the pure half.
 *
 * A TradingView alert can POST its message to a URL when it fires. A webhook
 * source (table `tv_webhook_sources`) gives one strategy definition a URL and
 * a secret; the alert's message is a small JSON document that names the
 * signal. This module parses and checks that message. It reads no settings
 * and touches no database, so the rules are testable on their own; the route
 * (routes/tradingviewWebhook.ts) and the processor
 * (services/tradingviewProcessor.ts) do the rest.
 *
 * What TradingView imposes (support article 43000529348):
 *   - it sends from four published IPv4 addresses, to port 80 or 443 only;
 *   - the body is the alert message, sent as application/json when it parses;
 *   - no custom headers, so the secret travels in the body;
 *   - the request is cancelled after 3 seconds, so the receiver answers first
 *     and acts afterwards.
 *
 * TradingView's MCP server is a different thing and is not used here: its
 * terms forbid feeding its data into automated trading.
 */
import crypto from 'crypto';

/** The rule-set `engine` of a definition whose signals come from TradingView. */
export const TRADINGVIEW_ENGINE = 'tradingview';

/** The addresses TradingView documents as the source of its webhooks. */
export const TRADINGVIEW_IPS = [
  '52.89.214.238',
  '34.212.75.30',
  '54.218.53.128',
  '52.32.178.7',
] as const;

export function isTradingViewRuleSet(ruleSet: unknown): boolean {
  if (!ruleSet || typeof ruleSet !== 'object') return false;
  const engine = (ruleSet as Record<string, unknown>).engine;
  return typeof engine === 'string' && engine.trim().toLowerCase() === TRADINGVIEW_ENGINE;
}

// --------------------------------------------------------------------------
// Secrets
// --------------------------------------------------------------------------

/** A new source secret: 32 random bytes, URL-safe. */
export function newSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** What is stored: the secret's SHA-256. The secret itself is shown once. */
export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** Constant-time check of a presented secret against the stored hash. */
export function secretMatches(presented: unknown, storedHash: string): boolean {
  if (typeof presented !== 'string' || presented.length === 0 || presented.length > 512) {
    return false;
  }
  const a = Buffer.from(hashSecret(presented), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// --------------------------------------------------------------------------
// Sender address
// --------------------------------------------------------------------------

/** `::ffff:52.89.214.238` (an IPv4 address on a dual-stack socket) → the IPv4. */
export function normaliseIp(ip: string | undefined | null): string {
  const value = String(ip ?? '').trim();
  return value.toLowerCase().startsWith('::ffff:') ? value.slice(7) : value;
}

/** The setting's list, or `'any'`. An empty value means TradingView's list. */
export function parseIpList(raw: string | undefined | null): string[] | 'any' {
  const value = String(raw ?? '').trim();
  if (value.toLowerCase() === 'any') return 'any';
  const list = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : [...TRADINGVIEW_IPS];
}

export function ipAllowed(ip: string | undefined | null, allowed: string[] | 'any'): boolean {
  if (allowed === 'any') return true;
  const sender = normaliseIp(ip);
  return sender !== '' && allowed.includes(sender);
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6 = /^[0-9a-f:]+$/i;

/** Settings check for TRADINGVIEW_WEBHOOK_IPS: a reason, or null when fine. */
export function webhookIpList(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'any') return null;
  for (const part of trimmed.split(',').map((s) => s.trim())) {
    if (!part) continue;
    if (!IPV4.test(part) && !(part.includes(':') && IPV6.test(part))) {
      return `'${part}' is not an IP address`;
    }
  }
  return null;
}

// --------------------------------------------------------------------------
// The alert message
// --------------------------------------------------------------------------

export type AlertSignal = 'long' | 'short' | 'flat';

export interface TradingViewAlert {
  signal: AlertSignal;
  /** As sent, e.g. `OANDA:EURUSD`. */
  ticker: string;
  price: number;
  /** ISO 8601, from `{{timenow}}`. */
  time: string;
  /** A protective stop for an entry, when the alert carries one. */
  stop: number | null;
  /** Free text, e.g. `{{strategy.order.comment}}`; kept as the reason. */
  comment: string | null;
}

export type ParseResult = { ok: true; alert: TradingViewAlert } | { ok: false; error: string };

function positiveNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/**
 * Read an alert message. The secret is checked by the caller, before this.
 *
 * `signal` is the position the strategy wants after this alert: `long`,
 * `short` or `flat`, which is what Pine's `{{strategy.market_position}}`
 * gives. `buy` and `sell` are refused on purpose: `sell` can mean "close the
 * long" or "go short", and guessing between them is how a strategy ends up
 * in a position it never asked for.
 */
export function parseAlert(body: unknown): ParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      error: 'the alert message is not a JSON object (check the message template)',
    };
  }
  const b = body as Record<string, unknown>;

  const signal = String(b.signal ?? '')
    .trim()
    .toLowerCase();
  if (signal !== 'long' && signal !== 'short' && signal !== 'flat') {
    return {
      ok: false,
      error: `signal must be long, short or flat (got '${String(b.signal ?? '').slice(0, 32)}')`,
    };
  }

  const ticker = typeof b.ticker === 'string' ? b.ticker.trim() : '';
  if (!ticker || ticker.length > 64) {
    return { ok: false, error: 'ticker is missing' };
  }

  const price = positiveNumber(b.price);
  if (price === null) {
    return { ok: false, error: 'price must be a positive number' };
  }

  const time = typeof b.time === 'string' ? b.time.trim() : '';
  const parsed = Date.parse(time);
  if (!time || !Number.isFinite(parsed)) {
    return { ok: false, error: 'time must be an ISO 8601 time ({{timenow}})' };
  }

  let stop: number | null = null;
  if (b.stop !== undefined && b.stop !== null && b.stop !== '') {
    stop = positiveNumber(b.stop);
    if (stop === null) return { ok: false, error: 'stop, when sent, must be a positive number' };
  }

  const comment =
    typeof b.comment === 'string' && b.comment.trim() !== ''
      ? b.comment.trim().slice(0, 200)
      : null;

  return {
    ok: true,
    alert: {
      signal: signal as AlertSignal,
      ticker,
      price,
      time: new Date(parsed).toISOString(),
      stop,
      comment,
    },
  };
}

/** `OANDA:EUR/USD` → `EURUSD`: no exchange prefix, letters and digits only. */
export function normaliseTicker(ticker: string): string {
  const bare = ticker.includes(':') ? ticker.slice(ticker.lastIndexOf(':') + 1) : ticker;
  return bare.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Whether an alert's ticker is the source's instrument. With `tvTicker` set
 * on the source, the alert must send exactly that (case aside); otherwise the
 * bare tickers must match, so `FX:EURUSD` matches a definition on `EUR_USD`.
 */
export function tickerMatches(
  alertTicker: string,
  definitionSymbol: string,
  tvTicker: string | null | undefined
): boolean {
  if (tvTicker && tvTicker.trim()) {
    return alertTicker.trim().toUpperCase() === tvTicker.trim().toUpperCase();
  }
  const a = normaliseTicker(alertTicker);
  return a !== '' && a === normaliseTicker(definitionSymbol);
}

/** Why an alert's time is not fresh enough to act on, or null when it is. */
export function staleReason(
  alertTimeIso: string,
  nowMs: number,
  maxAgeSeconds: number
): string | null {
  const age = (nowMs - Date.parse(alertTimeIso)) / 1000;
  if (age > maxAgeSeconds) {
    return `alert is ${Math.round(age)}s old, over the ${maxAgeSeconds}s limit`;
  }
  // TradingView's clock and ours may disagree by a little, never by a minute.
  if (age < -60) return 'alert time is more than a minute in the future';
  return null;
}

/**
 * The alert message to paste into TradingView. Pine strategies fill the
 * placeholders; for a plain price alert, replace the signal placeholder with
 * the literal `long`, `short` or `flat`.
 */
export function messageTemplate(secret: string): string {
  return JSON.stringify(
    {
      secret,
      ticker: '{{exchange}}:{{ticker}}',
      signal: '{{strategy.market_position}}',
      price: '{{close}}',
      time: '{{timenow}}',
      comment: '{{strategy.order.comment}}',
    },
    null,
    2
  );
}
