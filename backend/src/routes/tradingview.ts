/**
 * TradingView webhook alerts.
 *
 * Two routers:
 *
 *   The receiver, mounted **before** login auth, because TradingView cannot
 *   log in. It is guarded instead by the setting TRADINGVIEW_WEBHOOKS_ENABLED,
 *   the sender address (TRADINGVIEW_WEBHOOK_IPS, read through TRUST_PROXY)
 *   and the source's secret, in that order:
 *
 *     POST /api/webhooks/tradingview/:sourceId
 *
 *   It answers within milliseconds (TradingView gives up after 3 seconds)
 *   and the alert is acted on afterwards (services/tradingviewProcessor.ts).
 *
 *   The management routes, behind login like the rest of the API:
 *
 *     GET    /api/tradingview/sources             — sources, and the receiver's state
 *     POST   /api/tradingview/sources             — new source (and its definition)
 *     PATCH  /api/tradingview/sources/:id         — rename, enable, allow orders
 *     POST   /api/tradingview/sources/:id/secret  — replace the secret
 *     DELETE /api/tradingview/sources/:id
 *     GET    /api/tradingview/sources/:id/events  — recent alerts and what became of them
 *
 *   Allowing a source to place orders needs the same step-up as placing an
 *   order (trading token and MFA, when configured).
 */
import express from 'express';
import type { Request, Response } from 'express';
import { configService } from '../config/configService.js';
import { readBool } from '../config/read.js';
import { logger } from '../services/logger.js';
import { isMfaRequired, isTradingAuthRequired, orderAuth } from '../middleware/orderAuth.js';
import {
  hashSecret,
  ipAllowed,
  isTradingViewRuleSet,
  messageTemplate,
  newSecret,
  normaliseIp,
  parseAlert,
  parseIpList,
  secretMatches,
  tickerMatches,
  TRADINGVIEW_ENGINE,
} from '../services/tradingviewAlerts.js';
import {
  withoutSecret,
  type TradingViewRepository,
  type WebhookSourceRow,
  type WebhookSourceView,
} from '../services/tradingviewRepository.js';
import type { QueuedAlert } from '../services/tradingviewProcessor.js';
import type { StrategyRepository } from '../services/strategyRepository.js';

export const WEBHOOK_BASE_PATH = '/api/webhooks/tradingview';

export function webhooksEnabled(): boolean {
  return readBool(
    { TRADINGVIEW_WEBHOOKS_ENABLED: configService.get('TRADINGVIEW_WEBHOOKS_ENABLED') },
    'TRADINGVIEW_WEBHOOKS_ENABLED',
    false
  );
}

export interface WebhookRouterDeps {
  repo: Pick<TradingViewRepository, 'getSource' | 'insertEvent'>;
  enqueue(item: QueuedAlert): void;
  enabled?: () => boolean;
  allowedIps?: () => string[] | 'any';
  now?: () => number;
}

/** A refused alert is stored at most this often per source, so a flood of
 *  bad requests cannot fill the table. The rest are only logged. */
const REJECTION_RECORD_INTERVAL_MS = 60_000;

export function createTradingViewWebhookRouter(deps: WebhookRouterDeps) {
  const router = express.Router();
  const enabled = deps.enabled ?? webhooksEnabled;
  const allowedIps =
    deps.allowedIps ?? (() => parseIpList(configService.get('TRADINGVIEW_WEBHOOK_IPS')));
  const now = deps.now ?? (() => Date.now());
  const lastRejectionRecorded = new Map<number, number>();

  async function reject(
    res: Response,
    status: number,
    sourceId: number,
    ip: string,
    detail: string,
    body: unknown
  ) {
    logger.warn({ source_id: sourceId, remote_ip: ip, detail }, 'tradingview alert refused');
    const last = lastRejectionRecorded.get(sourceId) ?? 0;
    if (now() - last >= REJECTION_RECORD_INTERVAL_MS) {
      lastRejectionRecorded.set(sourceId, now());
      await deps.repo
        .insertEvent({
          source_id: sourceId,
          remote_ip: ip || null,
          status: 'rejected',
          detail,
          body: status === 401 || status === 403 ? null : withoutSecret(body),
        })
        .catch(() => undefined);
    }
    res.status(status).json({ error: detail });
  }

  router.post('/:sourceId', async (req: Request, res: Response) => {
    // Off, the receiver does not exist as far as anyone outside can tell.
    if (!enabled()) return res.status(404).json({ error: 'Not found' });
    const sourceId = Number(req.params.sourceId);
    if (!Number.isInteger(sourceId) || sourceId <= 0) {
      return res.status(404).json({ error: 'Not found' });
    }
    try {
      const source = await deps.repo.getSource(sourceId);
      if (!source || !source.enabled) return res.status(404).json({ error: 'Not found' });

      const ip = normaliseIp(req.ip);
      if (!ipAllowed(ip, allowedIps())) {
        return reject(
          res,
          403,
          sourceId,
          ip,
          `sender ${ip || 'unknown'} is not a TradingView address (TRADINGVIEW_WEBHOOK_IPS; ` +
            'if this is your reverse proxy, add it to TRUST_PROXY)',
          null
        );
      }
      const body = req.body as Record<string, unknown> | undefined;
      if (!secretMatches(body?.secret, source.secret_hash)) {
        return reject(res, 401, sourceId, ip, 'wrong or missing secret', null);
      }
      const parsed = parseAlert(body);
      if (!parsed.ok) return reject(res, 400, sourceId, ip, parsed.error, body);
      const { alert } = parsed;
      if (!tickerMatches(alert.ticker, source.symbol, source.tv_ticker)) {
        return reject(
          res,
          422,
          sourceId,
          ip,
          `ticker ${alert.ticker} is not this source's instrument (${source.tv_ticker || source.symbol})`,
          body
        );
      }

      const eventId = await deps.repo.insertEvent({
        source_id: sourceId,
        remote_ip: ip || null,
        status: 'received',
        signal: alert.signal,
        ticker: alert.ticker,
        price: alert.price,
        alert_time: alert.time,
        body: withoutSecret(body),
      });
      // Answer first: TradingView cancels the request after 3 seconds.
      res.status(202).json({ accepted: true, event_id: eventId });
      deps.enqueue({
        eventId,
        source: {
          id: source.id,
          name: source.name,
          definition_id: source.definition_id,
          place_orders: source.place_orders,
        },
        alert,
      });
    } catch (err) {
      logger.error(
        { source_id: sourceId, err: err instanceof Error ? err.message : String(err) },
        'tradingview receiver failed'
      );
      if (!res.headersSent) res.status(500).json({ error: 'Receiver failed' });
    }
  });

  return router;
}

// ---------------------------------------------------------------------------
// Management
// ---------------------------------------------------------------------------

export interface AdminRouterDeps {
  repo: TradingViewRepository;
  strategies: Pick<StrategyRepository, 'createDefinition' | 'findDefinition'>;
}

function fail(res: Response, status: number, error: string, detail?: unknown) {
  res.status(status).json({ error, detail, timestamp: new Date().toISOString() });
}

/** A source as the page sees it: never the secret's hash. */
function publicSource(row: WebhookSourceView | WebhookSourceRow) {
  const { secret_hash: _hash, ...rest } = row as WebhookSourceView;
  const { rule_set: _ruleSet, ...view } = rest as WebhookSourceView;
  return { ...view, webhook_path: `${WEBHOOK_BASE_PATH}/${row.id}` };
}

function cleanTicker(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const s = String(value).trim();
  return s ? s.slice(0, 64) : null;
}

/** Turning orders on needs step-up; everything else, and turning them off, does not. */
function stepUpWhenAllowingOrders(req: Request, res: Response, next: () => void) {
  if (req.body?.place_orders === true) return orderAuth(req, res, next);
  return next();
}

export function createTradingViewAdminRouter(deps: AdminRouterDeps) {
  const router = express.Router();
  const { repo, strategies } = deps;

  router.get('/sources', async (_req: Request, res: Response) => {
    try {
      const rows = await repo.listSources();
      res.json({
        sources: rows.map(publicSource),
        receiver: {
          enabled: webhooksEnabled(),
          path: WEBHOOK_BASE_PATH,
          allowed_ips: parseIpList(configService.get('TRADINGVIEW_WEBHOOK_IPS')),
          max_age_seconds: Number(configService.get('TRADINGVIEW_ALERT_MAX_AGE_SECONDS') ?? 60),
        },
        auth: {
          trading_token_required: isTradingAuthRequired(),
          mfa_required: isMfaRequired(),
        },
      });
    } catch (error: any) {
      fail(res, 500, 'Failed to list TradingView sources', error?.message ?? 'unknown');
    }
  });

  router.post('/sources', async (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 128) : '';
      if (!name) return fail(res, 400, 'name is required');

      let definitionId: number;
      if (b.definition_id !== undefined && b.definition_id !== null && b.definition_id !== '') {
        definitionId = Number(b.definition_id);
        const definition = Number.isInteger(definitionId)
          ? await strategies.findDefinition(definitionId)
          : null;
        if (!definition) return fail(res, 404, `Definition ${b.definition_id} not found`);
        if (!isTradingViewRuleSet(definition.rule_set)) {
          return fail(
            res,
            400,
            `Definition ${definitionId} is not a TradingView definition; its own rules would trade alongside the alerts`
          );
        }
      } else {
        const symbol = typeof b.symbol === 'string' ? b.symbol.trim() : '';
        const timeframe = typeof b.timeframe === 'string' ? b.timeframe.trim() : '';
        if (!symbol || !timeframe) {
          return fail(res, 400, 'symbol and timeframe are required for a new definition');
        }
        // The alert says which way; how much is the app's decision, in the
        // venue's own units (shares, units or lots), like any rule-set's
        // fixed sizing. A per-leg size can still be set when deploying.
        const size = Number(b.size);
        if (!Number.isFinite(size) || size <= 0) {
          return fail(res, 400, "size must be a positive number, in the venue's units");
        }
        const maxOrders = Number(b.max_orders_per_day);
        const risk: Record<string, unknown> =
          Number.isFinite(maxOrders) && maxOrders > 0
            ? { max_orders_per_day: Math.floor(maxOrders) }
            : {};
        const definition = await strategies.createDefinition({
          name,
          symbol,
          timeframe,
          broker: typeof b.broker === 'string' && b.broker ? b.broker : undefined,
          sec_type:
            typeof b.sec_type === 'string' && b.sec_type ? b.sec_type.toUpperCase() : 'CASH',
          exchange: typeof b.exchange === 'string' && b.exchange ? b.exchange : undefined,
          currency: typeof b.currency === 'string' && b.currency ? b.currency : undefined,
          rule_set: { engine: TRADINGVIEW_ENGINE, sizing: { type: 'fixed', size }, risk },
          holdout_start: null,
        });
        definitionId = definition.id;
      }

      const secret = newSecret();
      const row = await repo.createSource({
        name,
        definition_id: definitionId,
        secret_hash: hashSecret(secret),
        tv_ticker: cleanTicker(b.tv_ticker) ?? null,
      });
      const view = await repo.getSource(row.id);
      res.status(201).json({
        source: publicSource(view ?? row),
        // Shown once: only its hash is kept.
        secret,
        message_template: messageTemplate(secret),
      });
    } catch (error: any) {
      fail(res, 500, 'Failed to create TradingView source', error?.message ?? 'unknown');
    }
  });

  router.patch('/sources/:id', stepUpWhenAllowingOrders, async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      const b = req.body || {};
      const patch: Parameters<TradingViewRepository['updateSource']>[1] = {};
      if (typeof b.name === 'string' && b.name.trim()) patch.name = b.name.trim().slice(0, 128);
      if (typeof b.enabled === 'boolean') patch.enabled = b.enabled;
      if (typeof b.place_orders === 'boolean') patch.place_orders = b.place_orders;
      const ticker = cleanTicker(b.tv_ticker);
      if (ticker !== undefined) patch.tv_ticker = ticker;
      const row = Number.isInteger(id) ? await repo.updateSource(id, patch) : null;
      if (!row) return fail(res, 404, `Source ${req.params.id} not found`);
      const view = await repo.getSource(id);
      res.json({ source: publicSource(view ?? row) });
    } catch (error: any) {
      fail(res, 500, 'Failed to update TradingView source', error?.message ?? 'unknown');
    }
  });

  router.post('/sources/:id/secret', async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      const secret = newSecret();
      const row = Number.isInteger(id)
        ? await repo.updateSource(id, { secret_hash: hashSecret(secret) })
        : null;
      if (!row) return fail(res, 404, `Source ${req.params.id} not found`);
      res.json({ secret, message_template: messageTemplate(secret) });
    } catch (error: any) {
      fail(res, 500, 'Failed to replace the secret', error?.message ?? 'unknown');
    }
  });

  router.delete('/sources/:id', async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      const deleted = Number.isInteger(id) ? await repo.deleteSource(id) : false;
      if (!deleted) return fail(res, 404, `Source ${req.params.id} not found`);
      res.json({ deleted: true });
    } catch (error: any) {
      fail(res, 500, 'Failed to delete TradingView source', error?.message ?? 'unknown');
    }
  });

  router.get('/sources/:id/events', async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) return fail(res, 404, `Source ${req.params.id} not found`);
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
      res.json({ events: await repo.listEvents(id, limit) });
    } catch (error: any) {
      fail(res, 500, 'Failed to list alerts', error?.message ?? 'unknown');
    }
  });

  return router;
}
