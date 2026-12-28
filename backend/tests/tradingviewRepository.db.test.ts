/**
 * The TradingView sources and events SQL against a real database. Runs only
 * with DB_TESTS=1.
 */
import fs from 'fs';
import path from 'path';

import { Pool } from 'pg';

import { TradingViewRepository } from '../src/services/tradingviewRepository.js';

const run = process.env.DB_TESTS === '1' ? describe : describe.skip;

run('TradingViewRepository with a database', () => {
  let pool: Pool;
  let repo: TradingViewRepository;
  let definitionId: number;

  beforeAll(async () => {
    pool = new Pool({
      host: process.env.POSTGRES_HOST,
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
      database: process.env.POSTGRES_DB,
    });
    const migration = path.join(
      __dirname,
      '../src/database/migrations/012_tradingview_webhooks.sql'
    );
    await pool.query(fs.readFileSync(migration, 'utf8'));
    const def = await pool.query(
      `INSERT INTO strategy_definitions (name, symbol, timeframe, rule_set)
       VALUES ('tv-db-test', 'EURUSD', '1hour', '{"engine":"tradingview"}'::jsonb)
       RETURNING id`
    );
    definitionId = Number(def.rows[0].id);
    repo = new TradingViewRepository({
      query: (text, params) => pool.query(text, params as any[]),
    });
  });

  afterAll(async () => {
    await pool.query('DELETE FROM strategy_definitions WHERE id = $1', [definitionId]);
    await pool.end();
  });

  it('stores a source, its events and their outcome, and deletes them together', async () => {
    const source = await repo.createSource({
      name: 'tv-db-test',
      definition_id: definitionId,
      secret_hash: 'a'.repeat(64),
    });
    const id = Number(source.id);
    expect(source.place_orders).toBe(false);

    const view = await repo.getSource(id);
    expect(view?.symbol).toBe('EURUSD');
    expect(view?.rule_set).toEqual({ engine: 'tradingview' });

    const updated = await repo.updateSource(id, { place_orders: true, tv_ticker: 'OANDA:EURUSD' });
    expect(updated?.place_orders).toBe(true);
    expect(updated?.tv_ticker).toBe('OANDA:EURUSD');

    const eventId = await repo.insertEvent({
      source_id: id,
      remote_ip: '52.89.214.238',
      status: 'received',
      signal: 'long',
      ticker: 'OANDA:EURUSD',
      price: 1.0912,
      alert_time: '2026-12-28T03:00:00Z',
      body: { signal: 'long' },
    });
    await repo.finishEvent(eventId, 'applied', 'long on 1 run', [{ run_id: 1, placed: false }]);
    const [event] = await repo.listEvents(id);
    expect(event.status).toBe('applied');
    expect(event.outcome).toEqual([{ run_id: 1, placed: false }]);
    expect((await repo.getSource(id))?.last_event_at).not.toBeNull();

    expect(await repo.deleteSource(id)).toBe(true);
    expect(await repo.listEvents(id)).toEqual([]);
  });
});
