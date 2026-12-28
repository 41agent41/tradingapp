/**
 * Strategy runner (Systematic Trading roadmap — Phase 2 / A2 + Phase 3 / A3).
 *
 * For every `status='running'` strategy run, on a timer, pull the latest
 * closed bars for the run's symbol/timeframe, ask the IB service to evaluate
 * the rule-set against the newest bar (threading the run's current position),
 * persist the resulting signal and fan it out over Socket.IO.
 *
 * A3 adds execution: a newly-recorded **actionable** signal is handed to the
 * `ExecutionEngine`, which (behind the `SYSTEMATIC_EXECUTION_ENABLED` gate and
 * a battery of fail-closed risk caps) maps it to a gated, audited **paper**
 * order through the shared order path and links it back to the signal row.
 * Both gates default off, so with only `SYSTEMATIC_ENABLED=true` the runner is
 * still strictly signal-only.
 *
 *   strategy_runs (running) ─▶ runner ─▶ broker_service /market-data/history
 *                                            │
 *                                            ▼
 *                             broker_service /strategies/evaluate  ─▶ {signal,…}
 *                                            │
 *                                            ▼
 *                      strategy_signals (dedupe: one per closed bar)
 *                                            │
 *                                            ▼
 *                        Socket.IO room  strategy:<runId>
 *
 * Design mirrors `backfillScheduler.ts`: opt-in (`SYSTEMATIC_ENABLED`), a
 * non-overlapping timer, and fully-injected dependencies so the orchestration
 * is unit-testable with no DB, IB Gateway or network.
 */

import axios from 'axios';
import { logger } from './logger.js';
import { configService } from '../config/configService.js';
import { type EnvLike, definedOnly, readBool, readInt } from '../config/read.js';
import { applyTrail } from './stopManager.js';
import {
  loadConnectionLimits,
  evaluateAccountLimits,
  tradingDay,
  tradingDayTimeZone,
  type AccountLimitBreach,
  type EquityMarks,
} from './accountLimits.js';
import {
  evaluateKillSwitch,
  haltAlertKey,
  killSwitchConfig,
  triggerAlert,
  type KillSwitchTrigger,
} from './killSwitch.js';
import {
  connectionActiveRuns,
  connectionBreakerOpen,
  connectionPositionDivergence,
  killSwitchTriggers as killSwitchTriggerCount,
  stopsTightened as stopsTightenedCount,
  unprotectedPositions,
} from './metrics.js';
import { notifier, type Alert } from './notifier.js';
import { newsCalendar } from './newsCalendar.js';
import {
  defaultFlattenDeps,
  describeFlatten,
  flattenConnection,
  flattenSucceeded,
  type FlattenResult,
} from './flatten.js';
import { inWeekendWindow } from './propRules.js';
import { dbService } from './database.js';
import { MarketDataService } from './marketDataService.js';
import { StrategyRepository, type ActiveRun, type StagingGroup } from './strategyRepository.js';
import { isTradingViewRuleSet } from './tradingviewAlerts.js';
import { ExecutionRepository } from './executionRepository.js';
import { submitCreateOrder } from './orderService.js';
import {
  isLiveTradingEnabled,
  isSystematicExecutionEnabled,
  systematicMaxOrdersPerDay,
} from './orderTypes.js';
import type { InstrumentSpec } from './orderSizing.js';
import {
  DEFAULT_BROKER_ACCOUNT,
  LEGACY_BROKER,
  connectionLabel,
  connectionOf,
  type Connection,
} from './orderTypes.js';
import {
  ExecutionEngine,
  normaliseSignal,
  type ConnectionLimits,
  type ExecutionContext,
  type ExecutionResult,
  type PortfolioLimits,
} from './executionEngine.js';

const BROKER_SERVICE_URL = process.env.BROKER_SERVICE_URL || 'http://broker_service:8000';

/** The runner's settings, from `.env` or the Settings page. */
export function runnerSettings(
  env: EnvLike = configService.asEnv()
): Required<Omit<StrategyRunnerOptions, 'deps' | 'emit'>> {
  return {
    enabled: readBool(env, 'SYSTEMATIC_ENABLED', false),
    intervalSeconds: readInt(env, 'SYSTEMATIC_INTERVAL_SECONDS', 60, 5),
    initialDelayMs: readInt(env, 'SYSTEMATIC_INITIAL_DELAY_MS', 15000, 0),
    // Connections are processed concurrently, bounded. Under ~10 connections
    // this is ample; materially beyond that the runner wants a work-queue.
    maxConnectionConcurrency: readInt(env, 'SYSTEMATIC_MAX_CONNECTION_CONCURRENCY', 4, 1),
    breakerThreshold: readInt(env, 'SYSTEMATIC_CONNECTION_BREAKER_THRESHOLD', 3, 1),
    breakerCooldownSeconds: readInt(env, 'SYSTEMATIC_CONNECTION_BREAKER_COOLDOWN_SECONDS', 300, 10),
  };
}

/** Changing any of these restarts the runner's timer with the new values. */
export const RUNNER_SETTING_KEYS = [
  'SYSTEMATIC_ENABLED',
  'SYSTEMATIC_INTERVAL_SECONDS',
  'SYSTEMATIC_INITIAL_DELAY_MS',
  'SYSTEMATIC_MAX_CONNECTION_CONCURRENCY',
  'SYSTEMATIC_CONNECTION_BREAKER_THRESHOLD',
  'SYSTEMATIC_CONNECTION_BREAKER_COOLDOWN_SECONDS',
] as const;

// Fractional lot sizes do not compare exactly, so the reconciliation check
// needs a tolerance rather than strict equality.
// Both read per use, so a change on the Settings page applies on the next run.
function reconciliationTolerance(): number {
  const n = Number(configService.get('POSITION_RECONCILIATION_TOLERANCE') ?? '0.0001');
  return Number.isFinite(n) && n >= 0 ? n : 0.0001;
}

function positionLookbackHours(): number {
  return Math.max(
    1,
    parseInt(configService.get('ORDER_POSITION_LOOKBACK_HOURS') || '168', 10) || 168
  );
}

export interface RawBar {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PositionState {
  size: number;
  avg_price: number;
  /** What the app's own fills imply it holds, for the reconciliation check.
   *  Null when unavailable. Never used as the position itself (E-0). */
  derived_size?: number | null;
  /** The protective stop currently attached at the venue (E-3). The trail
   *  compares against this rather than against carried state. */
  stop_loss?: number | null;
}

/** One position as the venue reports it. */
interface VenuePosition {
  size: number;
  avgPrice: number;
  stopLoss: number | null;
}

export interface EvaluateContext {
  symbol: string;
  timeframe: string;
}

export interface EvaluateResult {
  /** 'long' | 'short' | 'flat' | 'none' (pre-E1: 'buy' | 'sell'). */
  signal: string;
  entry: boolean;
  exit: boolean;
  entry_reason?: string;
  exit_reason?: string;
  in_session: boolean;
  bar_time: string;
  /** Protective stop the rule engine resolved for this entry (E-2). */
  stop_price?: number | null;
  /** Set when a stop was declared but could not be resolved — the engine
   *  refuses the entry rather than opening unprotected. */
  stop_error?: string | null;
  has_stop_rule?: boolean;
  /** The stop the rules want for an **open** position on this bar (E-3).
   *  Independent of the signal: trailing happens on bars the rules say
   *  nothing about. */
  trail?: { stop_price: number | null; direction: string | null; error: string | null };
}

export interface StrategySignalRecord {
  run_id: number;
  bar_time: string;
  signal: string;
  reason: string | null;
  entry: boolean;
  exit: boolean;
  in_session: boolean;
  position_size: number;
}

/** What became of a signal handed to the runner from outside. */
export interface ExternalSignalOutcome {
  /** False when the same run already has a signal at this time. */
  inserted: boolean;
  signalId: number | null;
  /** Null when nothing was sent to the engine: a duplicate, a
   *  non-actionable signal, or a record-only source. */
  execution: ExecutionResult | null;
}

/** Everything the runner needs from the outside world. Defaults wire to the
 *  repository, the IB service over HTTP and the order-audit net exposure. */
export interface StrategyRunnerDeps {
  listActiveRuns(): Promise<ActiveRun[]>;
  /** Latest closed bars for the run's instrument, fetched from the run's own
   *  broker (`source=run.broker`) so an MT5/Alpaca/OANDA run never evaluates
   *  IB data, with the definition's sec_type/exchange/currency scoping the
   *  contract beyond default US stocks. */
  fetchHistory(run: ActiveRun): Promise<RawBar[]>;
  getPosition(run: ActiveRun): Promise<PositionState>;
  /** `context` names the run's instrument and bar size explicitly. The rule
   *  engine ignores it; a Jesse strategy uses it for `self.symbol` and to
   *  anchor `get_candles()` on its higher timeframes without inferring the
   *  base timeframe from bar spacing. */
  evaluate(
    bars: RawBar[],
    ruleSet: Record<string, unknown>,
    position: PositionState,
    context?: EvaluateContext
  ): Promise<EvaluateResult>;
  latestSignalBarTime(runId: number): Promise<string | null>;
  insertSignal(record: StrategySignalRecord): Promise<{ inserted: boolean; id?: number | null }>;
  markEvaluated(runId: number, atIso: string): Promise<void>;
  markError(runId: number, error: string): Promise<void>;
  emit(runId: number, payload: Record<string, unknown>): void;
  now(): number;
  /** A3 execution: map an actionable signal to a gated, audited paper order.
   *  Optional so the signal-only path (and its tests) run without it. */
  executeSignal?(ctx: ExecutionContext): Promise<ExecutionResult>;
  /** E-3: move an open position's stop at the venue. Optional so a runner
   *  without stop management behaves as before. */
  modifyStop?(connection: Connection, symbol: string, stopPrice: number): Promise<void>;
  /** The venue's price increment for a symbol, so a trail is compared at the
   *  precision the venue stores a stop. Optional: without it the raw price is
   *  used. */
  priceIncrement?(connection: Connection, symbol: string): Promise<number | null>;
  /** E-5: record / read the stop in force for a run's position, and the last
   *  fill on its symbol — the inputs the gap detector needs. */
  setCurrentStop?(runId: number, stop: number | null): Promise<void>;
  getCurrentStop?(runId: number): Promise<number | null>;
  lastFillPrice?(connection: Connection, symbol: string): Promise<number | null>;
  connectionEquity?(connection: Connection): Promise<number | null>;
  /** E-5: deliver an operational alert. */
  sendAlert?(alert: Alert): Promise<{ sent: boolean; reason?: string }>;
  /** E-5: an alerted condition cleared. Lifts its suppression and, when a
   *  message is given, tells the operator it is resolved. */
  resolveAlert?(
    key: string,
    message?: { title: string; detail?: string; context?: Record<string, unknown> }
  ): Promise<unknown>;
  /** E-6: halt new entries on a connection after a critical kill-switch
   *  trigger. `created` is false when it was already halted. */
  haltConnection?(
    connection: Connection,
    cause: { kind: string; detail: string; runId: number }
  ): Promise<{ created: boolean }>;
  /** E-6: close every open position on a connection, after a critical
   *  trigger under `KILL_SWITCH_ACTION=flatten`. */
  flattenConnection?(connection: Connection, accountMode: string): Promise<FlattenResult>;
  /** Record the connection's equity and return its marks (start of day,
   *  high-water mark), or null when equity is unknown. */
  trackEquity?(connection: Connection): Promise<EquityMarks | null>;
  /** The connection's declared caps, for the equity-limit alerts. */
  connectionLimits?(connection: Connection): Promise<ConnectionLimits | null>;
  /** C-3 staged deploy. Optional so a runner without groups behaves as before. */
  listStagingGroups?(): Promise<StagingGroup[]>;
  admitGroup?(groupId: number): Promise<number>;
  abandonGroup?(groupId: number, reason: string): Promise<number>;
}

export interface StrategyRunnerOptions {
  deps?: Partial<StrategyRunnerDeps>;
  enabled?: boolean;
  intervalSeconds?: number;
  initialDelayMs?: number;
  emit?: (runId: number, payload: Record<string, unknown>) => void;
  maxConnectionConcurrency?: number;
  breakerThreshold?: number;
  breakerCooldownSeconds?: number;
}

/**
 * A price rounded to the venue's increment, without float noise
 * (`1.0797726` with an increment of `0.00001` is `1.07977`). Unchanged when
 * the increment is unknown.
 */
export function roundToIncrement(price: number, increment: number | null | undefined): number {
  if (!increment || !(increment > 0) || !Number.isFinite(price)) return price;
  return Number((Math.round(price / increment) * increment).toFixed(decimalsOf(increment)));
}

/** Decimal places in a number as written: 0.25 → 2, 1e-7 → 7. */
function decimalsOf(value: number): number {
  const [mantissa, exponent] = String(value).toLowerCase().split('e');
  const fraction = (mantissa.split('.')[1] ?? '').length;
  return Math.min(20, Math.max(0, fraction - Number(exponent ?? 0)));
}

/**
 * Drop the bar that is still forming.
 *
 * Venues return the current, unfinished bar along with the history (MT5's
 * `copy_rates_from_pos` and IB's historical data both do). Evaluating it would
 * decide on a bar that is seconds old — and because signals dedupe on
 * `bar_time`, that decision is never revisited once the bar actually closes.
 * It also skews `bar_extreme` stops: the forming bar's low is roughly the
 * current price. A bar is closed once its start plus one bar length has
 * passed; timeframes without a fixed length (tick) are left untouched.
 */
export function closedBars(bars: RawBar[], timeframe: string, nowMs: number): RawBar[] {
  const seconds = MarketDataService.timeframeSeconds(timeframe);
  if (seconds <= 0) return bars;
  const nowSeconds = nowMs / 1000;
  return bars.filter((b) => Number(b.timestamp) + seconds <= nowSeconds);
}

// Fetch a history window generous enough that the longest indicator (e.g.
// sma_50) and any higher-timeframe operand have plenty of warmup bars.
export function historyPeriodFor(timeframe: string): string {
  switch (timeframe) {
    case '1day':
      return '1Y';
    case '8hour':
    case '4hour':
      return '6M';
    case '1hour':
      return '1M';
    case 'tick':
      return '1D';
    default: // 1min / 5min / 15min / 30min
      return '10D';
  }
}

/** The symbol a run actually trades at its connection.
 *
 * A definition names a **canonical** instrument; each connection resolves that
 * to its own native symbol at deploy time (C-2) — EURUSD may be `EURUSD.a`
 * here and `EURUSD_i` on the next account. Runs created before C-2 have no
 * resolved symbol and fall back to the definition's, which is exactly the
 * single-connection behaviour they were created under.
 */
export function runSymbol(run: Pick<ActiveRun, 'symbol' | 'native_symbol'>): string {
  const native = (run.native_symbol ?? '').trim();
  return native || run.symbol;
}

/** Alert titles for the equity limits. */
const LIMIT_TITLES: Record<AccountLimitBreach['kind'], string> = {
  daily_equity_loss: 'Daily loss limit reached',
  drawdown: 'Drawdown limit reached',
  prop_daily_loss: 'Prop daily loss buffer reached',
  prop_max_loss: 'Prop max loss buffer reached',
};

/**
 * Fleet-wide caps, plus the currency check any aggregate depends on (C-4).
 *
 * The fleet is configured as single-currency, which is what makes a portfolio
 * cap possible without FX conversion. That is an assumption to **enforce, not
 * trust**: a connection opened later in another denomination would make every
 * aggregate silently wrong — the numbers still add up, they just stop meaning
 * anything. So the connections' reported currencies are checked against
 * `PORTFOLIO_BASE_CURRENCY`, and a mismatch makes the cap refuse rather than
 * sum mixed units.
 */
async function fleetPortfolioLimits(): Promise<PortfolioLimits | null> {
  const cap = Number(configService.get('PORTFOLIO_MAX_DAILY_LOSS') ?? '');
  if (!Number.isFinite(cap) || cap <= 0) return null;

  const expected = (configService.get('PORTFOLIO_BASE_CURRENCY') || '').trim().toUpperCase();
  let currencies: string[] = [];
  try {
    const response = await axios.get(`${BROKER_SERVICE_URL}/providers`, {
      timeout: 15000,
      headers: { Connection: 'close' },
    });
    const connections = (response.data?.connections ?? {}) as Record<string, { currency?: string }>;
    currencies = [
      ...new Set(
        Object.values(connections)
          .map((c) => String(c.currency || '').toUpperCase())
          .filter(Boolean)
      ),
    ];
  } catch {
    // Unknown is not the same as consistent. Report inconsistent so the cap
    // refuses — a portfolio limit that cannot verify its own units must not
    // quietly wave orders through.
    return { max_daily_loss: cap, currency_consistent: false, currencies: [] };
  }

  const consistent =
    currencies.length <= 1 && (!expected || currencies.every((c) => c === expected));
  return { max_daily_loss: cap, currency_consistent: consistent, currencies };
}

function defaultDeps(
  emit: (runId: number, payload: Record<string, unknown>) => void
): StrategyRunnerDeps {
  const repo = new StrategyRepository(dbService);
  const executionRepo = new ExecutionRepository(dbService);
  const engine = new ExecutionEngine({
    executionEnabled: isSystematicExecutionEnabled,
    globalMaxOrdersPerDay: systematicMaxOrdersPerDay,
    getRunStatus: (id) => repo.getRunStatus(id),
    countOrdersToday: (id) => repo.countActedSignalsToday(id),
    countOrdersTodayAllRuns: () => repo.countActedSignalsTodayAllRuns(),
    submitOrder: (order, requestId) => submitCreateOrder(order, requestId),
    markActed: (signalId, orderAuditId) => repo.markSignalActed(signalId, orderAuditId),
    // Backs the `max_daily_loss` cap. Reads this run's own fills, so a second
    // run on the same symbol or a manual trade never consumes its budget.
    realisedPnlToday: async (runId) => (await executionRepo.realisedPnlTodayForRun(runId)).realised,
    // Backs `pct_equity` sizing, from the run's own connection.
    accountEquity: (connection) => venueEquity(connection),
    // Backs broker-native sizing: what one quantity unit means at this
    // connection and what sizes it accepts.
    instrumentSpec: (connection, symbol) => venueInstrumentSpec(connection, symbol),
    // C-4 account- and fleet-level caps.
    connectionLimits: (connection) => loadConnectionLimits(connection),
    countOrdersTodayForConnection: (connection) =>
      repo.countActedSignalsTodayForConnection(connection.broker, connection.brokerAccount),
    realisedPnlTodayForConnection: async (connection) =>
      (
        await executionRepo.realisedPnlTodayForConnection(
          connection.broker,
          connection.brokerAccount
        )
      ).realised,
    portfolioLimits: () => fleetPortfolioLimits(),
    realisedPnlTodayPortfolio: async () =>
      (await executionRepo.realisedPnlTodayAllConnections()).realised,
    sendAlert: (alert) => notifier.notify(alert),
    connectionHalt: (connection) => repo.activeHalt(connection.broker, connection.brokerAccount),
    equityMarks: (connection) => trackEquity(connection),
    newsCalendar: () => newsCalendar.current(),
    tradingTimeZone: () => tradingDayTimeZone(),
  });
  // Venue caches, keyed per **connection** (platform + account), not per
  // platform. Two accounts on one platform have different equity, different
  // positions, and — because the same instrument carries a different suffix
  // and lot step at every broker — different instrument specs. Keying on the
  // platform alone would serve account A's numbers to account B (C-0).
  //
  // `/account/positions` costs a round-trip, so one fetch serves every run on
  // that connection inside a short window instead of one per run per tick.
  // Fail-soft — an unreachable or unconfigured connection just means avg_price
  // stays 0, exactly as this behaved before the endpoint became venue-aware.
  const positionCache = new Map<string, { at: number; bySymbol: Map<string, VenuePosition> }>();
  const connectionKey = (connection: Connection) =>
    connectionLabel(connection.broker, connection.brokerAccount);
  const POSITION_TTL_MS = 30_000;
  // Equity cache, same shape and rationale: one `/account/summary` round-trip
  // serves every equity-sized run on that connection inside a short window.
  // Fail-soft to null — the sizer then refuses with a reason rather than
  // sizing off an invented equity figure.
  const equityCache = new Map<
    string,
    { at: number; equity: number | null; balance: number | null }
  >();
  const EQUITY_TTL_MS = 60_000;
  // Instrument specs barely change, so they are cached for far longer than
  // equity or average cost — a lot step is a property of the instrument at
  // that broker, not of the account balance.
  const specCache = new Map<string, { at: number; spec: InstrumentSpec | null }>();
  const SPEC_TTL_MS = 15 * 60_000;
  const venueInstrumentSpec = async (
    connection: Connection,
    symbol: string
  ): Promise<InstrumentSpec | null> => {
    const key = `${connectionLabel(connection.broker, connection.brokerAccount)}:${symbol.toUpperCase()}`;
    const cached = specCache.get(key);
    if (cached && Date.now() - cached.at <= SPEC_TTL_MS) return cached.spec;
    let spec: InstrumentSpec | null = null;
    try {
      const response = await axios.get(`${BROKER_SERVICE_URL}/instrument/spec`, {
        params: { broker: connection.broker, account: connection.brokerAccount, symbol },
        timeout: 30000,
        headers: { Connection: 'close' },
      });
      const data = response.data ?? {};
      spec = {
        unit: String(data.unit || 'shares'),
        minSize: Number(data.min_size) || 1,
        sizeStep: Number(data.size_step) || 1,
        maxSize: data.max_size == null ? null : Number(data.max_size),
        contractSize: Number(data.contract_size) || 1,
        stopsLevel: data.stops_level == null ? null : Number(data.stops_level),
        point: data.point == null ? null : Number(data.point),
        tickValue: data.tick_value == null ? null : Number(data.tick_value),
        tickSize: data.tick_size == null ? null : Number(data.tick_size),
      };
    } catch {
      spec = null;
    }
    specCache.set(key, { at: Date.now(), spec });
    return spec;
  };
  const venueAccount = async (
    connection: Connection
  ): Promise<{ equity: number | null; balance: number | null }> => {
    const key = connectionLabel(connection.broker, connection.brokerAccount);
    const cached = equityCache.get(key);
    if (cached && Date.now() - cached.at <= EQUITY_TTL_MS) return cached;
    let equity: number | null = null;
    let balance: number | null = null;
    try {
      const response = await axios.get(`${BROKER_SERVICE_URL}/account/summary`, {
        params: { broker: connection.broker, account: connection.brokerAccount },
        timeout: 30000,
        headers: { Connection: 'close' },
      });
      const value = Number(response.data?.net_liquidation);
      equity = Number.isFinite(value) && value > 0 ? value : null;
      const cash = Number(response.data?.total_cash_value);
      balance = Number.isFinite(cash) && cash > 0 ? cash : null;
    } catch {
      equity = null;
      balance = null;
    }
    const reading = { at: Date.now(), equity, balance };
    equityCache.set(key, reading);
    return reading;
  };
  const venueEquity = async (connection: Connection): Promise<number | null> =>
    (await venueAccount(connection)).equity;
  /** Record the connection's equity against its marks. Null when the venue
   *  reports none, which the limits treat as unknown, never as zero. */
  const trackEquity = async (connection: Connection): Promise<EquityMarks | null> => {
    const { equity, balance } = await venueAccount(connection);
    if (equity == null) return null;
    return repo.recordEquity(
      connection.broker,
      connection.brokerAccount,
      tradingDay(new Date()),
      equity,
      balance
    );
  };
  /** Every position the venue reports for a connection, keyed by symbol.
   *
   *  Throws rather than returning empty on failure. An unreachable venue is
   *  **not evidence of a flat account** — see `getPosition` below, where
   *  treating it as flat is the difference between holding a position and
   *  opening a second one on top of it. */
  const venuePositions = async (connection: Connection): Promise<Map<string, VenuePosition>> => {
    const key = connectionKey(connection);
    const cached = positionCache.get(key);
    if (cached && Date.now() - cached.at <= POSITION_TTL_MS) return cached.bySymbol;

    const response = await axios.get(`${BROKER_SERVICE_URL}/account/positions`, {
      params: { broker: connection.broker, account: connection.brokerAccount },
      timeout: 30000,
      headers: { Connection: 'close' },
    });
    const bySymbol = new Map<string, VenuePosition>();
    for (const pos of Array.isArray(response.data) ? response.data : []) {
      const symbol = String(pos?.symbol ?? '').toUpperCase();
      if (!symbol) continue;
      const size = Number(pos?.position);
      const cost = Number(pos?.average_cost);
      const stop = Number(pos?.stop_loss);
      bySymbol.set(symbol, {
        size: Number.isFinite(size) ? size : 0,
        avgPrice: Number.isFinite(cost) && cost > 0 ? cost : 0,
        stopLoss: Number.isFinite(stop) && stop > 0 ? stop : null,
      });
    }
    positionCache.set(key, { at: Date.now(), bySymbol });
    return bySymbol;
  };

  return {
    listActiveRuns: () => repo.listActiveRuns(),
    fetchHistory: async (run) => {
      const response = await axios.get(`${BROKER_SERVICE_URL}/market-data/history`, {
        params: {
          // The connection's own name for the instrument (C-2). EURUSD is
          // EURUSD.a at one broker and EURUSD_i at the next, so fetching the
          // definition's canonical symbol would 404 — or worse, silently
          // return a different instrument's bars.
          symbol: runSymbol(run),
          timeframe: run.timeframe,
          period: historyPeriodFor(run.timeframe),
          secType: run.sec_type || 'STK',
          exchange: run.exchange || 'SMART',
          currency: run.currency || 'USD',
          source: run.broker || LEGACY_BROKER,
          account: run.broker_account || DEFAULT_BROKER_ACCOUNT,
        },
        timeout: 60000,
        headers: { Connection: 'close' },
      });
      const bars = Array.isArray(response.data?.bars) ? response.data.bars : [];
      return bars.map((b: any) => ({
        timestamp: b.timestamp,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      }));
    },
    getPosition: async (run) => {
      // **The venue is the source of truth** (Component E — E-0).
      //
      // This used to derive the position from the run's own recorded fills
      // plus its working orders, deliberately scoped by `runId` so a second
      // run on the same symbol could not interfere. Two things changed:
      //
      //  - E10 makes that isolation unnecessary — one strategy per instrument
      //    per account means the venue's net position for this connection and
      //    symbol *is* this run's position, with no attribution to do.
      //  - E-2 puts stops at the broker, so **the broker closes positions the
      //    app did not close**. A fills-derived figure counting only orders
      //    this run placed would never see that exit, and the run would keep
      //    trading against a position that no longer exists.
      //
      // It also means a manual intervention — closing a trade yourself in the
      // terminal — is picked up correctly on the next bar instead of
      // desynchronising the run.
      const connection = connectionOf(run);
      const symbol = runSymbol(run).toUpperCase();

      // No try/catch. An unreachable venue must **fail the evaluation**, not
      // report flat: flat is an actionable state that would let the strategy
      // open a position on top of one it already holds. The caller records the
      // error on the run and counts it against the connection's breaker.
      const positions = await venuePositions(connection);
      const venue = positions.get(symbol) ?? { size: 0, avgPrice: 0, stopLoss: null };

      // Reconciliation, not authority. The fills-derived figure is what the
      // app *believes* it holds; a persistent disagreement means fills are
      // being missed — exactly the class of bug C-0 addressed — so it is
      // surfaced rather than silently reconciled away. Fail-soft: losing the
      // check must not stop trading on a position the venue reported fine.
      let derived: number | null = null;
      try {
        const size = await executionRepo.netPositionWithOpenOrders({
          broker: connection.broker,
          brokerAccount: connection.brokerAccount,
          symbol,
          accountMode: run.account_mode,
          runId: run.id,
          lookbackHours: positionLookbackHours(),
        });
        derived = Number.isFinite(size) ? size : null;
      } catch {
        derived = null;
      }

      return {
        size: venue.size,
        avg_price: venue.avgPrice,
        stop_loss: venue.stopLoss,
        derived_size: derived,
      };
    },
    evaluate: async (bars, ruleSet, position, context) => {
      const response = await axios.post(
        `${BROKER_SERVICE_URL}/strategies/evaluate`,
        { bars, rule_set: ruleSet, position, ...(context ?? {}) },
        { timeout: 30000, headers: { Connection: 'close' } }
      );
      return response.data as EvaluateResult;
    },
    latestSignalBarTime: (runId) => repo.latestSignalBarTime(runId),
    insertSignal: async (record) => {
      const { inserted, row } = await repo.insertSignal(record);
      return { inserted, id: row?.id ?? null };
    },
    markEvaluated: (runId, atIso) => repo.markRunEvaluated(runId, atIso),
    markError: (runId, error) => repo.markRunError(runId, error),
    emit,
    now: () => Date.now(),
    executeSignal: async (ctx) => {
      const result = await engine.execute(ctx);
      // The cached position predates this order; the next read must see it.
      if (result.placed) positionCache.delete(connectionKey(connectionOf(ctx.run)));
      return result;
    },
    setCurrentStop: (runId, stop) => repo.setCurrentStop(runId, stop),
    getCurrentStop: (runId) => repo.getCurrentStop(runId),
    lastFillPrice: (connection, symbol) =>
      executionRepo.lastFillPrice(connection.broker, connection.brokerAccount, symbol),
    connectionEquity: (connection) => venueEquity(connection),
    sendAlert: (alert) => notifier.notify(alert),
    resolveAlert: (key, message) => notifier.resolve(key, message),
    trackEquity: (connection) => trackEquity(connection),
    connectionLimits: (connection) => loadConnectionLimits(connection),
    haltConnection: async (connection, cause) => {
      const { created } = await repo.haltConnection({
        broker: connection.broker,
        brokerAccount: connection.brokerAccount,
        triggerKind: cause.kind,
        detail: cause.detail,
        runId: cause.runId,
      });
      return { created };
    },
    flattenConnection: async (connection, accountMode) => {
      // Read the account fresh, and drop the cache after: a run must not act
      // on the position that was just closed.
      positionCache.delete(connectionKey(connection));
      try {
        return await flattenConnection(
          {
            ...defaultFlattenDeps(),
            instrumentSpec: (c, symbol) => venueInstrumentSpec(c, symbol),
          },
          connection,
          accountMode,
          'killswitch'
        );
      } finally {
        positionCache.delete(connectionKey(connection));
      }
    },
    priceIncrement: async (connection, symbol) => {
      const spec = await venueInstrumentSpec(connection, symbol);
      const increment = Number(spec?.tickSize) || Number(spec?.point) || 0;
      return increment > 0 ? increment : null;
    },
    modifyStop: async (connection, symbol, stopPrice) => {
      // The cached stop is about to be stale; without this the next tick
      // re-sends the same modify until the cache expires.
      positionCache.delete(connectionKey(connection));
      await axios.post(
        `${BROKER_SERVICE_URL}/positions/${encodeURIComponent(symbol)}/stop`,
        { stop_loss: stopPrice },
        {
          params: { broker: connection.broker, account: connection.brokerAccount },
          timeout: 30000,
          headers: { Connection: 'close' },
        }
      );
    },
    listStagingGroups: () => repo.listStagingGroups(),
    admitGroup: (groupId) => repo.admitGroup(groupId),
    abandonGroup: (groupId, reason) => repo.abandonGroup(groupId, reason),
  };
}

/**
 * Whether an evaluation error says the connection is unhealthy. No HTTP
 * response (refused, reset, timed out) or a 5xx is the venue or the broker
 * service; 408 and 429 are transient. Any other 4xx is a deterministic
 * refusal of this request, so retrying on another run would succeed.
 */
export function isConnectionFailure(err: unknown): boolean {
  const status = (err as { response?: { status?: unknown } } | null)?.response?.status;
  if (typeof status !== 'number') return true;
  return status >= 500 || status === 408 || status === 429;
}

export class StrategyRunner {
  private readonly deps: StrategyRunnerDeps;
  private enabled: boolean;
  private intervalMs: number;
  private initialDelayMs: number;

  private maxConnectionConcurrency: number;
  private breakerThreshold: number;
  private breakerCooldownMs: number;
  /** Consecutive failures and cooldown deadline, keyed by connection label. */
  private readonly breakers = new Map<string, { failures: number; openUntil: number }>();

  private timer: NodeJS.Timeout | null = null;
  private initialTimer: NodeJS.Timeout | null = null;
  private running = false;
  private started = false;
  private lastRunAt: number | null = null;
  private lastError: string | null = null;

  // Diagnostics.
  public runs = 0;
  public runsEvaluated = 0;
  public signalsRecorded = 0;
  public ordersPlaced = 0;
  public errors = 0;
  public skipped = 0;
  public groupsAdmitted = 0;
  public groupsAbandoned = 0;
  public positionDivergences = 0;
  public stopsTightened = 0;
  public killSwitchTriggers = 0;
  public killSwitchHalts = 0;
  /** Equity-limit alerts currently raised, per connection label. */
  private activeLimitAlerts = new Map<string, Map<string, Alert>>();
  /** Open weekend-hold alerts, by alert key. */
  private activeWeekendAlerts = new Map<string, Alert>();
  /** Kill-switch alerts currently raised, per run: alert key → its alert. A
   *  key that stops firing is resolved, so the operator hears the all-clear
   *  and a recurrence alerts at once rather than being deduplicated. */
  private readonly activeKillSwitchAlerts = new Map<number, Map<string, Alert>>();
  /** Runs whose venue and fills-derived positions currently disagree. */
  private readonly divergentRuns = new Map<
    number,
    { connection: string; symbol: string; venue: number; derived: number }
  >();

  constructor(opts: StrategyRunnerOptions = {}) {
    const emit = opts.emit ?? (() => undefined);
    this.deps = { ...defaultDeps(emit), ...opts.deps } as StrategyRunnerDeps;
    const settings = { ...runnerSettings(), ...definedOnly(opts) };
    this.enabled = settings.enabled;
    this.intervalMs = settings.intervalSeconds * 1000;
    this.initialDelayMs = settings.initialDelayMs;
    this.maxConnectionConcurrency = settings.maxConnectionConcurrency;
    this.breakerThreshold = settings.breakerThreshold;
    this.breakerCooldownMs = settings.breakerCooldownSeconds * 1000;
  }

  /** Stops the runner's timer and takes new settings. Call `start()` to
   *  resume. A pass already in flight finishes; per-connection breakers and
   *  open alerts are kept. */
  reconfigure(opts: Omit<StrategyRunnerOptions, 'deps' | 'emit'>): void {
    this.stop();
    if (opts.enabled !== undefined) this.enabled = opts.enabled;
    if (opts.intervalSeconds !== undefined) this.intervalMs = opts.intervalSeconds * 1000;
    if (opts.initialDelayMs !== undefined) this.initialDelayMs = opts.initialDelayMs;
    if (opts.maxConnectionConcurrency !== undefined) {
      this.maxConnectionConcurrency = opts.maxConnectionConcurrency;
    }
    if (opts.breakerThreshold !== undefined) this.breakerThreshold = opts.breakerThreshold;
    if (opts.breakerCooldownSeconds !== undefined) {
      this.breakerCooldownMs = opts.breakerCooldownSeconds * 1000;
    }
  }

  // -------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------
  start(): void {
    if (!this.enabled) {
      logger.info(
        'systematic runner disabled (turn it on in Settings or with SYSTEMATIC_ENABLED=true)'
      );
      return;
    }
    if (this.started) return;
    this.started = true;
    const executing = isSystematicExecutionEnabled();
    logger.info(
      {
        interval_seconds: this.intervalMs / 1000,
        first_run_seconds: Math.round(this.initialDelayMs / 1000),
        execution_enabled: executing,
        live_trading_enabled: isLiveTradingEnabled(),
      },
      executing
        ? 'systematic strategy runner enabled (placing orders)'
        : 'systematic strategy runner enabled (signal-only)'
    );

    this.initialTimer = setTimeout(() => {
      void this.runOnce();
      this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
      this.timer?.unref?.();
    }, this.initialDelayMs);
    this.initialTimer?.unref?.();
  }

  stop(): void {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.timer) clearInterval(this.timer);
    this.initialTimer = null;
    this.timer = null;
    this.started = false;
  }

  // -------------------------------------------------------------------
  // Work
  // -------------------------------------------------------------------
  /** One evaluation pass over every running strategy. Never throws — per-run
   *  failures are isolated, counted and recorded on the run. */
  async runOnce(): Promise<void> {
    if (this.running) {
      logger.warn('previous systematic run still in progress — skipping this tick');
      return;
    }
    this.running = true;
    this.runs++;
    try {
      const activeRuns = await this.deps.listActiveRuns();
      await this.evaluateByConnection(activeRuns);
      // After evaluation, so a canary that just produced its first clean
      // decision can admit its siblings on the same tick rather than waiting
      // a full interval.
      await this.admitSettledGroups();
    } catch (err) {
      this.errors++;
      this.lastError = err instanceof Error ? err.message : String(err);
      logger.error({ err: this.lastError }, 'systematic run failed');
    } finally {
      this.lastRunAt = this.deps.now();
      this.running = false;
    }
  }

  /**
   * Evaluate every active run, grouped by connection (C-3 / C6).
   *
   * Connections run **concurrently**, bounded; runs within one connection run
   * **sequentially**. That split is the point: one MT5 sidecar is one terminal,
   * so hammering it in parallel helps nothing — but a sidecar that is powered
   * on and not answering (the common failure, since the terminal is a GUI app
   * that can sit at a login dialog) used to cost its full timeout *per run,
   * per tick*, with every other account's runs queued behind it. Three stuck
   * runs on the default 60s interval meant the healthy accounts stopped
   * evaluating altogether.
   */
  private async evaluateByConnection(runs: ActiveRun[]): Promise<void> {
    const byConnection = new Map<string, ActiveRun[]>();
    for (const run of runs) {
      const conn = connectionOf(run);
      const key = connectionLabel(conn.broker, conn.brokerAccount);
      const bucket = byConnection.get(key);
      if (bucket) bucket.push(run);
      else byConnection.set(key, [run]);
    }

    // Refresh the per-connection gauges every pass. Set explicitly for each
    // connection rather than incremented, so a connection whose runs all
    // stopped reads 0 instead of holding its last value forever.
    for (const [label, connectionRuns] of byConnection) {
      connectionActiveRuns.set({ connection: label }, connectionRuns.length);
      connectionBreakerOpen.set({ connection: label }, this.breakerIsOpen(label) ? 1 : 0);
    }

    const queue = [...byConnection.entries()];
    const width = Math.max(1, Math.min(this.maxConnectionConcurrency, queue.length));

    const worker = async (): Promise<void> => {
      for (;;) {
        const next = queue.shift();
        if (!next) return;
        const [label, connectionRuns] = next;
        if (this.breakerIsOpen(label)) {
          this.skipped += connectionRuns.length;
          continue;
        }
        if (this.deps.trackEquity) {
          await this.checkAccountLimits(connectionOf(connectionRuns[0]), label);
        }
        for (const run of connectionRuns) {
          await this.evaluateRun(run, label);
        }
      }
    };

    await Promise.all(Array.from({ length: width }, () => worker()));
  }

  /**
   * Move an open position's stop to what the rules want on this bar (E-3).
   *
   * Only tightens: `decideTrail` compares against the stop the venue already
   * holds, so the broker keeps the high-water mark and the app carries no
   * state. Failure is logged and counted, never fatal — a venue that refuses a
   * modify leaves the previous stop in place, which is degraded but still
   * protected, and failing the evaluation would stop the strategy managing
   * positions it can still manage.
   */
  private async trailStop(
    run: ActiveRun,
    position: PositionState,
    result: EvaluateResult,
    lastBar: RawBar,
    label: string
  ): Promise<void> {
    if (!this.deps.modifyStop) return;
    if (position.size === 0) return;
    const desired = result.trail?.stop_price ?? null;
    if (result.trail?.error) {
      logger.warn(
        { run_id: run.id, connection: label, err: result.trail.error },
        'trail stop could not be resolved — the existing stop remains'
      );
      return;
    }
    if (desired == null) return;
    // The venue stores a stop at its own price precision. Comparing the raw
    // resolved price against that rounded stop reads as "tighter" by a
    // fraction of a point forever, so the same modify would go out on every
    // tick. Round first, so a stop already in force is recognised.
    const increment = this.deps.priceIncrement
      ? await this.deps.priceIncrement(connectionOf(run), runSymbol(run)).catch(() => null)
      : null;
    const stop = roundToIncrement(desired, increment);

    const outcome = await applyTrail(
      { modifyStop: this.deps.modifyStop },
      {
        connection: connectionOf(run),
        position: {
          symbol: runSymbol(run),
          size: position.size,
          avgPrice: position.avg_price,
          stopLoss: position.stop_loss ?? null,
        },
        desiredStop: stop,
        referencePrice: lastBar.close,
      }
    );
    if (outcome.moved) {
      this.stopsTightened++;
      stopsTightenedCount.inc({ connection: label });
      // Record what is now in force, so a later gap can be measured against it.
      if (this.deps.setCurrentStop) {
        await this.deps.setCurrentStop(run.id, stop).catch(() => undefined);
      }
    }
    if (outcome.error) this.errors++;
  }

  /**
   * Record the connection's equity and page when it crosses an equity limit.
   *
   * Recording every pass is what makes the marks meaningful: the high-water
   * mark is only as high as the highest reading taken. The limits themselves
   * are enforced by the engine on each entry; this only tells the operator,
   * once per breach, and says when it clears. Never throws.
   */
  private async checkAccountLimits(connection: Connection, label: string): Promise<void> {
    if (!this.deps.trackEquity) return;
    try {
      const marks = await this.deps.trackEquity(connection);
      if (!marks) return;
      const limits = this.deps.connectionLimits
        ? await this.deps.connectionLimits(connection)
        : null;
      const previous = this.activeLimitAlerts.get(label) ?? new Map<string, Alert>();
      const current = new Map<string, Alert>();
      for (const breach of evaluateAccountLimits(marks, limits)) {
        const daily = breach.kind === 'daily_equity_loss' || breach.kind === 'prop_daily_loss';
        // The daily key carries the day, so tomorrow's breach is a new alert
        // rather than one suppressed as a repeat of today's.
        const key = `account-limit:${breach.kind}:${label}${daily ? `:${marks.trading_day}` : ''}`;
        const alert: Alert = {
          key,
          severity: 'critical',
          title: `${LIMIT_TITLES[breach.kind]} on ${label}`,
          detail:
            `${breach.kind.startsWith('prop_') ? '' : 'Equity '}${breach.detail}. ` +
            `New entries on ${label} are refused ` +
            (daily
              ? 'for the rest of the trading day.'
              : 'until equity recovers or the high-water mark is reset.') +
            ' Exits and stops still run.',
          context: {
            connection: label,
            equity: marks.equity,
            day_start_equity: marks.day_start_equity,
            high_water_mark: marks.high_water_mark,
            limit: breach.limit,
          },
        };
        current.set(key, alert);
        if (!previous.has(key)) {
          logger.warn({ connection: label, kind: breach.kind }, 'account equity limit reached');
          await this.deps.sendAlert?.(alert);
        }
      }
      for (const [key, alert] of previous) {
        if (current.has(key)) continue;
        await this.deps.resolveAlert?.(key, {
          title: `Resolved: ${alert.title}`,
          context: alert.context,
        });
      }
      if (current.size > 0) this.activeLimitAlerts.set(label, current);
      else this.activeLimitAlerts.delete(label);
    } catch (err) {
      // The engine still refuses entries when it cannot read equity; this is
      // only the alerting side.
      logger.warn({ connection: label, err: String(err) }, 'equity tracking failed');
    }
  }

  /**
   * Halt new entries on a connection and page the operator (E-6).
   *
   * Only the first halt pages: the connection stays halted, and later
   * triggers would only repeat it. A halt that cannot be recorded pages too,
   * because the operator then has to stop the connection by hand.
   */
  private async haltConnection(
    run: ActiveRun,
    connection: Connection,
    label: string,
    trigger: KillSwitchTrigger,
    flatten = false
  ): Promise<void> {
    if (!this.deps.haltConnection) return;
    try {
      const { created } = await this.deps.haltConnection(connection, {
        kind: trigger.kind,
        detail: trigger.detail,
        runId: run.id,
      });
      if (!created) return;
      this.killSwitchHalts++;
      logger.error(
        { run_id: run.id, connection: label, kind: trigger.kind },
        'kill switch halted entries on connection'
      );
      // Flatten only when this trigger created the halt: the halt is the
      // record that it already ran, so a condition that persists (an equity
      // floor, say) never sends a second round of closing orders.
      let flattened: FlattenResult | null = null;
      if (flatten && this.deps.flattenConnection) {
        flattened = await this.deps
          .flattenConnection(connection, run.account_mode)
          .catch((err) => ({
            closed: [],
            failed: [],
            error: String((err as Error)?.message ?? err),
          }));
        logger.error(
          { run_id: run.id, connection: label, flatten: flattened },
          'kill switch flattened connection'
        );
      }
      await this.deps.sendAlert?.({
        key: haltAlertKey(label),
        severity: 'critical',
        title: flattened
          ? flattenSucceeded(flattened)
            ? `Entries halted and positions closed on ${label}`
            : `Entries halted on ${label}, FLATTEN INCOMPLETE`
          : `Entries halted on ${label}`,
        detail:
          `The kill switch stopped new entries on ${label} after: ${trigger.title}. ` +
          (flattened
            ? `${describeFlatten(flattened)} `
            : 'Open positions keep their stops and exits still run. ') +
          'Resume the connection once the cause is understood.',
        context: {
          connection: label,
          trigger: trigger.kind,
          run_id: run.id,
          ...(flattened ? { flatten: flattened } : {}),
        },
      });
    } catch (err) {
      this.errors++;
      logger.error(
        { run_id: run.id, connection: label, err: String(err) },
        'kill switch could not halt connection'
      );
      await this.deps
        .sendAlert?.({
          key: `${haltAlertKey(label)}:failed`,
          severity: 'critical',
          title: `Kill switch could not halt ${label}`,
          detail:
            `${trigger.title}, but recording the halt failed (${String((err as Error)?.message ?? err)}). ` +
            'New entries are NOT blocked. Stop the connection by hand.',
          context: { connection: label, trigger: trigger.kind, run_id: run.id },
        })
        .catch(() => undefined);
    }
  }

  /**
   * Evaluate the kill-switch triggers for one run at bar close (E-5).
   *
   * Notify-only by default. Everything here is a *detectable aftermath* rather
   * than an intervention: with decisions at bar close the switch cannot stop a
   * gap, only notice one — so the honest job is to tell the operator, and
   * (from E-6) stop the next thing going wrong.
   *
   * Never throws. A failing kill switch must not take down the loop it is
   * watching over.
   */
  /**
   * Page when a prop account holds a position into its weekend window (R-P2).
   *
   * The engine already refuses new entries there; this covers the position
   * opened earlier that is still open, which most firms forbid holding over
   * the weekend. It does not close it: that is the operator's call, or the
   * kill switch's. Once per position and window; resolved when the position
   * is flat or the window ends. Never throws.
   */
  private async checkWeekendHold(
    run: ActiveRun,
    position: PositionState,
    label: string
  ): Promise<void> {
    if (!this.deps.sendAlert || !this.deps.connectionLimits) return;
    const key = `prop-weekend:${label}:${run.id}`;
    try {
      const limits = await this.deps.connectionLimits(connectionOf(run));
      const weekend = limits?.prop?.weekend;
      const timeZone = tradingDayTimeZone();
      const holding =
        Boolean(weekend) &&
        position.size !== 0 &&
        inWeekendWindow(new Date(this.deps.now()), weekend!, timeZone);
      const open = this.activeWeekendAlerts.get(key);
      if (holding && !open) {
        const alert: Alert = {
          key,
          severity: 'critical',
          title: `Position held into the weekend on ${label}`,
          detail:
            `${runSymbol(run)} is still open (${position.size}) after ${limits!.prop!.firm}'s ` +
            `weekend cutoff of ${weekend!.no_entries_after} (${timeZone}). The firm may ` +
            'close the account if it is held over the weekend; close it or confirm the ' +
            'account allows weekend holding.',
          context: { connection: label, run_id: run.id, size: position.size },
        };
        this.activeWeekendAlerts.set(key, alert);
        logger.warn({ connection: label, run_id: run.id }, 'prop position held into weekend');
        await this.deps.sendAlert(alert);
      } else if (!holding && open) {
        this.activeWeekendAlerts.delete(key);
        await this.deps.resolveAlert?.(key, { title: `Resolved: ${open.title}` });
      }
    } catch (err) {
      logger.warn({ connection: label, err: String(err) }, 'weekend hold check failed');
    }
  }

  private async checkKillSwitch(
    run: ActiveRun,
    position: PositionState,
    label: string
  ): Promise<void> {
    if (!this.deps.sendAlert) return;
    try {
      const connection = connectionOf(run);
      const symbol = runSymbol(run);
      const config = killSwitchConfig();

      const recordedStop = this.deps.getCurrentStop ? await this.deps.getCurrentStop(run.id) : null;

      // Only fetched when a gap is actually possible — flat, with a stop that
      // was in force. Every other bar this costs nothing.
      const closedWithStop = position.size === 0 && recordedStop != null;
      const lastFillPrice =
        closedWithStop && this.deps.lastFillPrice
          ? await this.deps.lastFillPrice(connection, symbol)
          : null;

      const equity =
        config.equityFloor > 0 && this.deps.connectionEquity
          ? await this.deps.connectionEquity(connection)
          : null;

      const triggers = evaluateKillSwitch(
        {
          runId: run.id,
          connection,
          symbol,
          positionSize: position.size,
          venueStop: position.stop_loss ?? null,
          recordedStop,
          hasStopRule: recordedStop != null || Boolean(position.stop_loss),
          derivedSize: position.derived_size ?? null,
          lastFillPrice,
          equity,
        },
        config
      );

      // Set explicitly both ways: a gauge left at 1 after the condition
      // cleared alerts forever, which trains an operator to ignore it.
      unprotectedPositions.set(
        { connection: label },
        triggers.some((t) => t.kind === 'unprotected_position') ? 1 : 0
      );

      // E-6: a critical trigger halts new entries on the whole connection. The
      // connection rather than the run, because every trigger here describes
      // the account (its stops, its fills, its equity), and a second run on
      // it would walk into the same condition. Warnings never halt: a
      // divergence is expected after every broker-side exit.
      const critical = triggers.find((t) => t.severity === 'critical');
      if ((config.action === 'halt' || config.action === 'flatten') && critical) {
        await this.haltConnection(run, connection, label, critical, config.action === 'flatten');
      }

      const previous = this.activeKillSwitchAlerts.get(run.id) ?? new Map<string, Alert>();
      const current = new Map<string, Alert>();
      for (const trigger of triggers) {
        this.killSwitchTriggers++;
        killSwitchTriggerCount.inc({ connection: label, kind: trigger.kind });
        logger.warn(
          { run_id: run.id, connection: label, kind: trigger.kind, detail: trigger.detail },
          'kill-switch trigger'
        );
        const alert = triggerAlert(trigger, config.action);
        await this.deps.sendAlert(alert);
        // A stop gap is a one-off aftermath, not an ongoing condition: it
        // never "resolves", so it is not tracked for an all-clear.
        if (trigger.kind !== 'stop_gap') current.set(alert.key, alert);
      }
      for (const [key, alert] of previous) {
        if (current.has(key)) continue;
        logger.info({ run_id: run.id, connection: label, key }, 'kill-switch condition cleared');
        await this.deps.resolveAlert?.(key, {
          title: `Resolved: ${alert.title}`,
          context: alert.context,
        });
      }
      if (current.size > 0) this.activeKillSwitchAlerts.set(run.id, current);
      else this.activeKillSwitchAlerts.delete(run.id);

      // Clear the recorded stop once the position is closed and its aftermath
      // has been judged — leaving it set would re-fire the gap check against a
      // stop that no longer protects anything.
      if (closedWithStop && this.deps.setCurrentStop) {
        await this.deps.setCurrentStop(run.id, null);
      }
    } catch (err) {
      this.errors++;
      this.lastError = err instanceof Error ? err.message : String(err);
      logger.error({ run_id: run.id, err: this.lastError }, 'kill-switch check failed');
    }
  }

  /**
   * Compare what the venue says this run holds against what its own fills
   * imply (E-0).
   *
   * The venue is authoritative, so a mismatch never changes the position used
   * for the decision — it is a **signal that the fills feed is wrong**, which
   * is the class of bug that silently corrupts realised P&L and therefore the
   * `max_daily_loss` cap. Divergence is expected and benign in two cases: a
   * broker-side stop or take-profit closed the position (the app placed no
   * order, so no fill is attributed to the run), and a manual trade. Both are
   * worth seeing; neither is worth halting for, which is why this reports
   * rather than refuses.
   */
  private checkReconciliation(run: ActiveRun, position: PositionState, label: string): void {
    const derived = position.derived_size;
    if (derived == null) return;
    // A tolerance, because fractional lot sizes do not compare exactly.
    if (Math.abs(derived - position.size) <= reconciliationTolerance()) {
      this.divergentRuns.delete(run.id);
      return;
    }
    this.positionDivergences++;
    connectionPositionDivergence.inc({ connection: label });
    this.divergentRuns.set(run.id, {
      connection: label,
      symbol: runSymbol(run),
      venue: position.size,
      derived,
    });
    logger.warn(
      {
        run_id: run.id,
        connection: label,
        symbol: runSymbol(run),
        venue_position: position.size,
        fills_derived_position: derived,
      },
      'position reconciliation mismatch — venue is authoritative, fills feed may be incomplete'
    );
  }

  // -------------------------------------------------------------------
  // Per-connection circuit breaker
  // -------------------------------------------------------------------
  /** Whether this connection is currently being skipped, and for how long. */
  private breakerIsOpen(label: string): boolean {
    const state = this.breakers.get(label);
    if (!state || state.failures < this.breakerThreshold) return false;
    if (this.deps.now() >= state.openUntil) {
      // Cooldown elapsed — let one tick through to probe. Failures are not
      // reset yet: a still-broken connection re-opens immediately rather than
      // getting a fresh budget of full-timeout attempts every cooldown.
      return false;
    }
    return true;
  }

  private recordConnectionFailure(label: string): void {
    const state = this.breakers.get(label) ?? { failures: 0, openUntil: 0 };
    state.failures += 1;
    if (state.failures >= this.breakerThreshold) {
      state.openUntil = this.deps.now() + this.breakerCooldownMs;
      logger.warn(
        { connection: label, failures: state.failures },
        'connection breaker open — skipping its runs until cooldown elapses'
      );
    }
    this.breakers.set(label, state);
  }

  private recordConnectionSuccess(label: string): void {
    if (this.breakers.has(label)) this.breakers.delete(label);
  }

  /**
   * Start the pending legs of any staging group whose canary has settled.
   *
   * The canary must have **evaluated at least once without error** and have
   * been running for `settle_seconds`. Both conditions matter: elapsed time
   * alone would admit a leg that started and immediately errored, and a clean
   * evaluation alone would admit before a full bar has closed on the slowest
   * timeframe in the group.
   *
   * A failed canary **abandons** the group rather than falling through to
   * admission — catching a bad edit before it reaches every account is the
   * entire purpose.
   */
  private async admitSettledGroups(): Promise<void> {
    if (!this.deps.listStagingGroups || !this.deps.admitGroup || !this.deps.abandonGroup) return;
    let groups;
    try {
      groups = await this.deps.listStagingGroups();
    } catch (err) {
      this.errors++;
      this.lastError = err instanceof Error ? err.message : String(err);
      logger.error({ err: this.lastError }, 'failed to list staging groups');
      return;
    }

    for (const group of groups) {
      try {
        if (group.pending_legs === 0) continue;

        if (group.canary_status !== 'running' || group.canary_last_error) {
          const reason =
            group.canary_last_error ??
            `canary run ${group.canary_run_id} is '${group.canary_status}', not running`;
          await this.deps.abandonGroup(group.id, `canary failed: ${reason}`);
          this.groupsAbandoned++;
          logger.warn({ group_id: group.id, reason }, 'run group abandoned — canary failed');
          continue;
        }

        if (!group.canary_last_evaluated_at) continue; // not yet evaluated once
        const elapsedMs = this.deps.now() - new Date(group.canary_started_at).getTime();
        if (elapsedMs < group.settle_seconds * 1000) continue;

        const started = await this.deps.admitGroup(group.id);
        this.groupsAdmitted++;
        logger.info({ group_id: group.id, legs_started: started }, 'run group admitted');
      } catch (err) {
        this.errors++;
        this.lastError = err instanceof Error ? err.message : String(err);
        logger.error({ group_id: group.id, err: this.lastError }, 'group admission failed');
      }
    }
  }

  private async evaluateRun(run: ActiveRun, connectionLabelOrNull?: string): Promise<void> {
    const label =
      connectionLabelOrNull ??
      connectionLabel(connectionOf(run).broker, connectionOf(run).brokerAccount);
    try {
      // A TradingView run's signals arrive by webhook (`applyExternalSignal`),
      // so there is nothing to evaluate. The tick still supervises it: the
      // position is read, reconciled and held to the kill switch and the
      // weekend rule like any other run's.
      if (isTradingViewRuleSet(run.rule_set)) {
        const position = await this.deps.getPosition(run);
        this.checkReconciliation(run, position, label);
        await this.checkKillSwitch(run, position, label);
        await this.checkWeekendHold(run, position, label);
        this.runsEvaluated++;
        this.recordConnectionSuccess(label);
        await this.deps.markEvaluated(run.id, new Date(this.deps.now()).toISOString());
        return;
      }

      const bars = closedBars(
        (await this.deps.fetchHistory(run)) ?? [],
        run.timeframe,
        this.deps.now()
      );
      if (bars.length === 0) {
        logger.warn({ run_id: run.id, symbol: runSymbol(run) }, 'no bars for strategy run');
        return;
      }

      const position = await this.deps.getPosition(run);
      this.checkReconciliation(run, position, label);
      const result = await this.deps.evaluate(bars, run.rule_set, position, {
        symbol: runSymbol(run),
        timeframe: run.timeframe,
      });

      // Trail the stop before considering the signal (E-3). Order matters: a
      // bar that both tightens the stop and produces an exit should tighten
      // first, so the position stays protected for the moment between the two
      // — and if the exit places successfully the trail was harmless anyway.
      await this.trailStop(run, position, result, bars[bars.length - 1], label);
      await this.checkKillSwitch(run, position, label);
      await this.checkWeekendHold(run, position, label);

      // Dedupe: one decision per closed bar. Skip if we already recorded this
      // bar for the run (the timer can fire faster than the bar cadence).
      const latest = await this.deps.latestSignalBarTime(run.id);
      if (latest && new Date(latest).getTime() === new Date(result.bar_time).getTime()) {
        this.runsEvaluated++;
        await this.deps.markEvaluated(run.id, new Date(this.deps.now()).toISOString());
        return;
      }

      await this.recordAndExecute(run, result, position, bars[bars.length - 1], {
        execute: true,
        // Once the signal is recorded the evaluation has succeeded: the
        // connection is healthy even if placing the order then fails.
        afterRecord: async () => {
          this.runsEvaluated++;
          this.recordConnectionSuccess(label);
          await this.deps.markEvaluated(run.id, new Date(this.deps.now()).toISOString());
        },
      });
    } catch (err) {
      this.errors++;
      this.lastError = err instanceof Error ? err.message : String(err);
      // A transport failure counts against the run's *connection*: the venue
      // being unreachable is a property of the connection, not of this one
      // strategy. A deterministic 4xx (a bad definition, an unknown symbol)
      // is this run's own problem and must not pause its siblings.
      if (isConnectionFailure(err)) this.recordConnectionFailure(label);
      logger.error(
        { run_id: run.id, connection: label, err: this.lastError },
        'strategy run evaluation failed'
      );
      await this.deps.markError(run.id, this.lastError).catch(() => undefined);
    }
  }

  /**
   * Act on a signal that came from outside the app: a TradingView alert
   * (services/tradingviewAlerts.ts). It takes the same path as a signal the
   * rule engine produced on a tick: the venue position is read, the signal is
   * recorded once per `barTime` (a resent alert is a duplicate, not a second
   * order), and, when `execute` is set, handed to the execution engine with
   * every one of its gates. Throws when the position cannot be read, so the
   * caller records the failure; never places an order in that case.
   */
  async applyExternalSignal(
    run: ActiveRun,
    input: {
      signal: 'long' | 'short' | 'flat';
      barTime: string;
      price: number;
      reason: string | null;
      stopPrice: number | null;
      execute: boolean;
    }
  ): Promise<ExternalSignalOutcome> {
    const label = connectionLabel(connectionOf(run).broker, connectionOf(run).brokerAccount);
    const position = await this.deps.getPosition(run);
    this.checkReconciliation(run, position, label);
    const entry = input.signal === 'long' || input.signal === 'short';
    const result: EvaluateResult = {
      signal: input.signal,
      entry,
      exit: input.signal === 'flat',
      entry_reason: entry ? (input.reason ?? undefined) : undefined,
      exit_reason: entry ? undefined : (input.reason ?? undefined),
      in_session: true,
      bar_time: input.barTime,
      stop_price: input.stopPrice,
      stop_error: null,
      // An alert that carries a stop is held to it like a strategy that
      // declares one; an alert without one places no stop.
      has_stop_rule: input.stopPrice != null,
    };
    const ts = Date.parse(input.barTime);
    const lastBar: RawBar = {
      timestamp: Number.isFinite(ts) ? Math.floor(ts / 1000) : 0,
      open: input.price,
      high: input.price,
      low: input.price,
      close: input.price,
      volume: 0,
    };
    return this.recordAndExecute(run, result, position, lastBar, { execute: input.execute });
  }

  /**
   * Record a decision as a signal row and, when it is new and actionable, hand
   * it to the execution engine. Shared by the tick (`evaluateRun`) and by
   * signals from outside (`applyExternalSignal`), so both are deduplicated,
   * gated, logged and broadcast the same way.
   */
  private async recordAndExecute(
    run: ActiveRun,
    result: EvaluateResult,
    position: PositionState,
    lastBar: RawBar,
    opts: { execute: boolean; afterRecord?: () => Promise<void> }
  ): Promise<ExternalSignalOutcome> {
    const intent = normaliseSignal(result.signal);
    const reason =
      intent === 'long' || intent === 'short'
        ? result.entry_reason || null
        : intent === 'flat'
          ? result.exit_reason || null
          : null;

    const { inserted, id } = await this.deps.insertSignal({
      run_id: run.id,
      bar_time: result.bar_time,
      signal: result.signal,
      reason,
      entry: result.entry,
      exit: result.exit,
      in_session: result.in_session,
      position_size: position.size,
    });

    if (opts.afterRecord) await opts.afterRecord();

    if (!inserted) {
      return { inserted: false, signalId: id ?? null, execution: null };
    }
    this.signalsRecorded++;

    // A3 execution: only newly-recorded, actionable signals are
    // considered. Everything else short-circuits inside the engine, gated
    // and fail-closed; a per-signal failure is isolated like an eval error.
    let execution: ExecutionResult | null = null;
    // `normaliseSignal` owns the vocabulary in one place, so the runner
    // and the engine cannot disagree about what counts as actionable —
    // and pre-E1 `buy`/`sell` rows keep working.
    const actionable = intent !== null;
    if (actionable && opts.execute && this.deps.executeSignal) {
      try {
        execution = await this.deps.executeSignal({
          run,
          signalId: id ?? null,
          signal: result.signal,
          barTime: result.bar_time,
          position,
          lastBar,
          // Carried straight through: the stop is resolved by the same
          // rule engine, from the same bars, that produced the signal —
          // recomputing it here would be a second implementation.
          stopPrice: result.stop_price ?? null,
          stopError: result.stop_error ?? null,
          hasStopRule: result.has_stop_rule ?? false,
        });
        if (execution.placed) {
          this.ordersPlaced++;
          // Record the stop this entry went out with, so the gap detector
          // has something to compare a later exit fill against (E-5). On
          // an exit, clear it: the position it protected is gone.
          if (this.deps.setCurrentStop) {
            await this.deps
              .setCurrentStop(run.id, execution.stopLoss ?? null)
              .catch(() => undefined);
          }
          logger.info(
            {
              run_id: run.id,
              symbol: run.symbol,
              action: execution.action,
              quantity: execution.quantity,
              order_audit_id: execution.orderAuditId,
            },
            'strategy order placed'
          );
        } else {
          logger.info(
            { run_id: run.id, symbol: run.symbol, reason: execution.reason },
            'strategy signal not executed'
          );
        }
      } catch (execErr) {
        this.errors++;
        const msg = execErr instanceof Error ? execErr.message : String(execErr);
        this.lastError = msg;
        execution = { placed: false, reason: `execution error: ${msg}` };
        logger.error({ run_id: run.id, err: msg }, 'strategy order execution failed');
      }
    }

    const payload = {
      run_id: run.id,
      symbol: run.symbol,
      timeframe: run.timeframe,
      bar_time: result.bar_time,
      signal: result.signal,
      reason,
      entry: result.entry,
      exit: result.exit,
      in_session: result.in_session,
      position_size: position.size,
      acted: execution?.placed ?? false,
      order_audit_id: execution?.placed ? execution.orderAuditId : null,
      execution_reason: execution && !execution.placed ? execution.reason : null,
    };
    this.deps.emit(run.id, payload);
    logger.info(
      {
        run_id: run.id,
        symbol: run.symbol,
        signal: result.signal,
        bar_time: result.bar_time,
        execution_reason: payload.execution_reason ?? undefined,
      },
      'strategy signal recorded'
    );
    return { inserted: true, signalId: id ?? null, execution };
  }

  // -------------------------------------------------------------------
  // Diagnostics
  // -------------------------------------------------------------------
  /** Whether the runner is switched on (SYSTEMATIC_ENABLED). */
  isEnabled(): boolean {
    return this.enabled;
  }

  status() {
    return {
      enabled: this.enabled,
      execution_enabled: isSystematicExecutionEnabled(),
      running: this.running,
      interval_seconds: this.intervalMs / 1000,
      last_run: this.lastRunAt ? new Date(this.lastRunAt).toISOString() : null,
      last_error: this.lastError,
      totals: {
        runs: this.runs,
        runs_evaluated: this.runsEvaluated,
        signals_recorded: this.signalsRecorded,
        orders_placed: this.ordersPlaced,
        errors: this.errors,
        skipped: this.skipped,
        groups_admitted: this.groupsAdmitted,
        groups_abandoned: this.groupsAbandoned,
        position_divergences: this.positionDivergences,
        stops_tightened: this.stopsTightened,
        kill_switch_triggers: this.killSwitchTriggers,
        kill_switch_halts: this.killSwitchHalts,
      },
      kill_switch: killSwitchConfig(),
      alerts: notifier.status(),
      divergent_runs: Object.fromEntries(this.divergentRuns),
      max_connection_concurrency: this.maxConnectionConcurrency,
      breakers: Object.fromEntries(
        [...this.breakers.entries()].map(([label, state]) => [
          label,
          { failures: state.failures, open: this.breakerIsOpen(label) },
        ])
      ),
    };
  }
}

export function createStrategyRunner(opts: StrategyRunnerOptions = {}): StrategyRunner {
  return new StrategyRunner(opts);
}
