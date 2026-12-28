/**
 * TradingView alerts, after the receiver has answered: turn an accepted alert
 * into a signal of every running run of the source's definition.
 *
 * The receiver must answer TradingView within 3 seconds, so it stores the
 * event and hands it here. The work then follows the runner's own path
 * (`StrategyRunner.applyExternalSignal`): read the venue position, record the
 * signal once per alert time, and, if the source may place orders, go through
 * every gate of the execution engine. A source that may not place orders only
 * records.
 *
 * Alerts for one source are handled one at a time, in arrival order, so a
 * `flat` that follows a `long` closely is never read against the position
 * before the long was placed.
 */
import { logger } from './logger.js';
import type { ActiveRun } from './strategyRepository.js';
import type { ExternalSignalOutcome } from './strategyRunner.js';
import { staleReason, type TradingViewAlert } from './tradingviewAlerts.js';
import type { WebhookEventStatus } from './tradingviewRepository.js';

export interface ProcessorDeps {
  /** Every running run of a definition. */
  runsForDefinition(definitionId: number): Promise<ActiveRun[]>;
  applyExternalSignal(
    run: ActiveRun,
    input: {
      signal: 'long' | 'short' | 'flat';
      barTime: string;
      price: number;
      reason: string | null;
      stopPrice: number | null;
      execute: boolean;
    }
  ): Promise<ExternalSignalOutcome>;
  finishEvent(
    id: number,
    status: WebhookEventStatus,
    detail: string | null,
    outcome: unknown
  ): Promise<void>;
  maxAgeSeconds(): number;
  /** Whether the strategy runner is on. Off, nothing supervises a position
   *  (kill switch, weekend rule), so alerts are recorded and not traded. */
  runnerEnabled(): boolean;
  now(): number;
}

export interface QueuedAlert {
  eventId: number;
  source: { id: number; name: string; definition_id: number; place_orders: boolean };
  alert: TradingViewAlert;
}

/** What happened on one run, as stored in the event's `outcome`. */
export interface RunOutcome {
  run_id: number;
  connection: string;
  account_mode: string;
  signal_id: number | null;
  duplicate: boolean;
  placed: boolean;
  order_audit_id: number | null;
  reason: string | null;
  error?: string;
}

export class TradingViewProcessor {
  private readonly chains = new Map<number, Promise<void>>();

  constructor(private readonly deps: ProcessorDeps) {}

  /** Queue an accepted alert behind any earlier one for the same source. */
  enqueue(item: QueuedAlert): Promise<void> {
    const previous = this.chains.get(item.source.id) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.process(item))
      .catch((err) => {
        logger.error(
          { event_id: item.eventId, err: err instanceof Error ? err.message : String(err) },
          'tradingview alert processing failed'
        );
      });
    this.chains.set(item.source.id, next);
    void next.finally(() => {
      if (this.chains.get(item.source.id) === next) this.chains.delete(item.source.id);
    });
    return next;
  }

  async process({ eventId, source, alert }: QueuedAlert): Promise<void> {
    const stale = staleReason(alert.time, this.deps.now(), this.deps.maxAgeSeconds());
    if (stale) {
      await this.deps.finishEvent(eventId, 'ignored', stale, null);
      return;
    }

    const runs = await this.deps.runsForDefinition(source.definition_id);
    if (runs.length === 0) {
      await this.deps.finishEvent(
        eventId,
        'ignored',
        `no running run of definition ${source.definition_id}; start one on the Systematic page`,
        null
      );
      return;
    }

    const runnerOff = source.place_orders && !this.deps.runnerEnabled();
    const execute = source.place_orders && !runnerOff;
    const notExecuted = runnerOff
      ? 'recorded only: the strategy runner is off (SYSTEMATIC_ENABLED), so nothing would supervise the position'
      : 'recorded only: this source does not place orders';

    const outcomes: RunOutcome[] = [];
    for (const run of runs) {
      const base = {
        run_id: run.id,
        connection: `${run.broker}:${run.broker_account}`,
        account_mode: run.account_mode,
      };
      try {
        const result = await this.deps.applyExternalSignal(run, {
          signal: alert.signal,
          barTime: alert.time,
          price: alert.price,
          reason: alert.comment
            ? `TradingView: ${alert.comment}`
            : `TradingView alert (${source.name})`,
          stopPrice: alert.stop,
          execute,
        });
        const execution = result.execution;
        outcomes.push({
          ...base,
          signal_id: result.signalId,
          duplicate: !result.inserted,
          placed: execution?.placed === true,
          order_audit_id: execution?.placed ? execution.orderAuditId : null,
          reason: !result.inserted
            ? 'duplicate: this run already has a signal at this alert time'
            : execution === null
              ? execute
                ? null
                : notExecuted
              : execution.placed
                ? null
                : execution.reason,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        outcomes.push({
          ...base,
          signal_id: null,
          duplicate: false,
          placed: false,
          order_audit_id: null,
          reason: null,
          error: message,
        });
      }
    }

    const failed = outcomes.filter((o) => o.error);
    const placed = outcomes.filter((o) => o.placed).length;
    const status: WebhookEventStatus = failed.length === outcomes.length ? 'failed' : 'applied';
    const detail =
      `${alert.signal} on ${outcomes.length} run${outcomes.length === 1 ? '' : 's'}: ` +
      `${placed} order${placed === 1 ? '' : 's'} placed` +
      (failed.length ? `, ${failed.length} failed (${failed[0].error})` : '');
    await this.deps.finishEvent(eventId, status, detail, outcomes);
    logger.info(
      { event_id: eventId, source_id: source.id, signal: alert.signal, status, placed },
      'tradingview alert processed'
    );
  }
}
