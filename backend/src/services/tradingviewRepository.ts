/**
 * Persistence for TradingView webhook sources and the alerts they receive
 * (`tv_webhook_sources`, `tv_webhook_events`; migration 012).
 */
import type { Querier } from './watchlistRepository.js';

export interface WebhookSourceRow {
  id: number;
  name: string;
  definition_id: number;
  secret_hash: string;
  tv_ticker: string | null;
  enabled: boolean;
  place_orders: boolean;
  last_event_at: string | null;
  created_at: string;
  updated_at: string;
}

/** A source joined to its definition, for the receiver and the page. */
export interface WebhookSourceView extends WebhookSourceRow {
  definition_name: string;
  symbol: string;
  timeframe: string;
  broker: string;
  rule_set: Record<string, unknown>;
}

export type WebhookEventStatus = 'received' | 'rejected' | 'applied' | 'ignored' | 'failed';

export interface WebhookEventRow {
  id: number;
  source_id: number;
  received_at: string;
  remote_ip: string | null;
  status: WebhookEventStatus;
  detail: string | null;
  signal: string | null;
  ticker: string | null;
  price: string | null;
  alert_time: string | null;
  body: Record<string, unknown> | null;
  outcome: unknown;
  processed_at: string | null;
}

export interface NewWebhookEvent {
  source_id: number;
  remote_ip: string | null;
  status: WebhookEventStatus;
  detail?: string | null;
  signal?: string | null;
  ticker?: string | null;
  price?: number | null;
  alert_time?: string | null;
  body?: Record<string, unknown> | null;
}

const VIEW = `
  SELECT s.*, d.name AS definition_name, d.symbol, d.timeframe, d.broker, d.rule_set
    FROM tv_webhook_sources s
    JOIN strategy_definitions d ON d.id = s.definition_id`;

/** The message as stored: everything but the secret. */
export function withoutSecret(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { secret: _secret, ...rest } = body as Record<string, unknown>;
  return rest;
}

export class TradingViewRepository {
  constructor(private db: Querier) {}

  async createSource(input: {
    name: string;
    definition_id: number;
    secret_hash: string;
    tv_ticker?: string | null;
  }): Promise<WebhookSourceRow> {
    const result = await this.db.query(
      `INSERT INTO tv_webhook_sources (name, definition_id, secret_hash, tv_ticker)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [input.name, input.definition_id, input.secret_hash, input.tv_ticker ?? null]
    );
    return result.rows[0] as WebhookSourceRow;
  }

  async listSources(): Promise<WebhookSourceView[]> {
    const result = await this.db.query(`${VIEW} ORDER BY s.id ASC`);
    return result.rows as WebhookSourceView[];
  }

  async getSource(id: number): Promise<WebhookSourceView | null> {
    const result = await this.db.query(`${VIEW} WHERE s.id = $1`, [id]);
    return (result.rows[0] as WebhookSourceView | undefined) ?? null;
  }

  async updateSource(
    id: number,
    patch: {
      name?: string;
      enabled?: boolean;
      place_orders?: boolean;
      tv_ticker?: string | null;
      secret_hash?: string;
    }
  ): Promise<WebhookSourceRow | null> {
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const key of ['name', 'enabled', 'place_orders', 'tv_ticker', 'secret_hash'] as const) {
      if (patch[key] !== undefined) {
        values.push(patch[key]);
        sets.push(`${key} = $${values.length}`);
      }
    }
    if (sets.length === 0) {
      const row = await this.getSource(id);
      return row;
    }
    const result = await this.db.query(
      `UPDATE tv_webhook_sources SET ${sets.join(', ')}, updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      values
    );
    return (result.rows[0] as WebhookSourceRow | undefined) ?? null;
  }

  async deleteSource(id: number): Promise<boolean> {
    const result = await this.db.query(
      'DELETE FROM tv_webhook_sources WHERE id = $1 RETURNING id',
      [id]
    );
    return result.rows.length > 0;
  }

  async insertEvent(event: NewWebhookEvent): Promise<number> {
    const result = await this.db.query(
      `INSERT INTO tv_webhook_events
         (source_id, remote_ip, status, detail, signal, ticker, price, alert_time, body)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        event.source_id,
        event.remote_ip,
        event.status,
        event.detail ?? null,
        event.signal ?? null,
        event.ticker ?? null,
        event.price ?? null,
        event.alert_time ?? null,
        event.body ? JSON.stringify(event.body) : null,
      ]
    );
    await this.db.query('UPDATE tv_webhook_sources SET last_event_at = NOW() WHERE id = $1', [
      event.source_id,
    ]);
    return Number(result.rows[0].id);
  }

  async finishEvent(
    id: number,
    status: WebhookEventStatus,
    detail: string | null,
    outcome: unknown
  ): Promise<void> {
    await this.db.query(
      `UPDATE tv_webhook_events
          SET status = $2, detail = $3, outcome = $4, processed_at = NOW()
        WHERE id = $1`,
      [id, status, detail, outcome === undefined ? null : JSON.stringify(outcome)]
    );
  }

  async listEvents(sourceId: number, limit = 50): Promise<WebhookEventRow[]> {
    const capped = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const result = await this.db.query(
      `SELECT * FROM tv_webhook_events WHERE source_id = $1
        ORDER BY received_at DESC, id DESC LIMIT $2`,
      [sourceId, capped]
    );
    return result.rows as WebhookEventRow[];
  }
}
