/**
 * The TradingView webhook receiver and its management routes. The
 * repositories are in-memory fakes, so the suite needs no database.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../src/services/database.js', () => ({
  dbService: { query: jest.fn() },
}));

import {
  createTradingViewAdminRouter,
  createTradingViewWebhookRouter,
} from '../src/routes/tradingview.js';
import { hashSecret } from '../src/services/tradingviewAlerts.js';

const SECRET = 'correct-horse-battery-staple';

function sourceView(overrides: Record<string, unknown> = {}) {
  return {
    id: 4,
    name: 'EURUSD breakout',
    definition_id: 9,
    secret_hash: hashSecret(SECRET),
    tv_ticker: null,
    enabled: true,
    place_orders: false,
    last_event_at: null,
    created_at: '2026-12-28T00:00:00Z',
    updated_at: '2026-12-28T00:00:00Z',
    definition_name: 'EURUSD breakout',
    symbol: 'EURUSD',
    timeframe: '1hour',
    broker: 'mt5',
    rule_set: { engine: 'tradingview' },
    ...overrides,
  };
}

function freshAlert(overrides: Record<string, unknown> = {}) {
  return {
    secret: SECRET,
    ticker: 'OANDA:EURUSD',
    signal: 'long',
    price: '1.0912',
    time: new Date().toISOString(),
    ...overrides,
  };
}

function receiver(
  opts: {
    source?: ReturnType<typeof sourceView> | null;
    enabled?: boolean;
    ips?: string[] | 'any';
  } = {}
) {
  const repo = {
    getSource: jest.fn().mockResolvedValue(opts.source === undefined ? sourceView() : opts.source),
    insertEvent: jest.fn().mockResolvedValue(55),
  };
  const enqueue = jest.fn();
  let clock = Date.now();
  const app = express();
  app.use(express.json());
  app.use(
    '/hook',
    createTradingViewWebhookRouter({
      repo,
      enqueue,
      enabled: () => opts.enabled ?? true,
      allowedIps: () => opts.ips ?? ['127.0.0.1'],
      now: () => (clock += 1000),
    })
  );
  return { app, repo, enqueue };
}

describe('POST /api/webhooks/tradingview/:sourceId', () => {
  it('accepts a good alert, answers 202 and queues it', async () => {
    const { app, repo, enqueue } = receiver();
    const res = await request(app).post('/hook/4').send(freshAlert());
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ accepted: true, event_id: 55 });
    const stored = repo.insertEvent.mock.calls[0][0];
    expect(stored.status).toBe('received');
    expect(stored.body.secret).toBeUndefined();
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: 55,
        source: expect.objectContaining({ id: 4, definition_id: 9, place_orders: false }),
        alert: expect.objectContaining({ signal: 'long', price: 1.0912 }),
      })
    );
  });

  it('answers 404 and records nothing while switched off', async () => {
    const { app, repo } = receiver({ enabled: false });
    const res = await request(app).post('/hook/4').send(freshAlert());
    expect(res.status).toBe(404);
    expect(repo.getSource).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown or disabled source', async () => {
    expect(
      (
        await request(receiver({ source: null }).app)
          .post('/hook/4')
          .send(freshAlert())
      ).status
    ).toBe(404);
    const disabled = receiver({ source: sourceView({ enabled: false }) });
    expect((await request(disabled.app).post('/hook/4').send(freshAlert())).status).toBe(404);
    expect(disabled.repo.insertEvent).not.toHaveBeenCalled();
  });

  it('refuses a sender that is not on the list', async () => {
    const { app, repo, enqueue } = receiver({ ips: ['52.89.214.238'] });
    const res = await request(app).post('/hook/4').send(freshAlert());
    expect(res.status).toBe(403);
    expect(enqueue).not.toHaveBeenCalled();
    expect(repo.insertEvent.mock.calls[0][0]).toEqual(
      expect.objectContaining({ status: 'rejected', body: null })
    );
  });

  it('refuses a wrong secret without storing the message', async () => {
    const { app, repo, enqueue } = receiver();
    const res = await request(app)
      .post('/hook/4')
      .send(freshAlert({ secret: 'nope' }));
    expect(res.status).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
    expect(repo.insertEvent.mock.calls[0][0].body).toBeNull();
  });

  it('refuses a malformed message and a different instrument', async () => {
    const bad = receiver();
    expect(
      (
        await request(bad.app)
          .post('/hook/4')
          .send(freshAlert({ signal: 'buy' }))
      ).status
    ).toBe(400);
    const other = receiver();
    const res = await request(other.app)
      .post('/hook/4')
      .send(freshAlert({ ticker: 'FX:GBPUSD' }));
    expect(res.status).toBe(422);
    expect(other.enqueue).not.toHaveBeenCalled();
  });

  it('stores refusals at most once a minute per source', async () => {
    const { app, repo } = receiver();
    await request(app)
      .post('/hook/4')
      .send(freshAlert({ secret: 'nope' }));
    await request(app)
      .post('/hook/4')
      .send(freshAlert({ secret: 'nope' }));
    expect(repo.insertEvent).toHaveBeenCalledTimes(1);
  });
});

describe('/api/tradingview management', () => {
  function admin() {
    const repo = {
      listSources: jest.fn().mockResolvedValue([sourceView()]),
      getSource: jest.fn().mockResolvedValue(sourceView()),
      createSource: jest.fn().mockResolvedValue(sourceView()),
      updateSource: jest.fn().mockResolvedValue(sourceView({ place_orders: true })),
      deleteSource: jest.fn().mockResolvedValue(true),
      listEvents: jest.fn().mockResolvedValue([]),
      insertEvent: jest.fn(),
      finishEvent: jest.fn(),
    };
    const strategies = {
      createDefinition: jest.fn().mockResolvedValue({ id: 9 }),
      findDefinition: jest.fn(),
    };
    const app = express();
    app.use(express.json());
    app.use(
      '/tv',
      createTradingViewAdminRouter({ repo: repo as any, strategies: strategies as any })
    );
    return { app, repo, strategies };
  }

  it('lists sources without their secret hash', async () => {
    const { app } = admin();
    const res = await request(app).get('/tv/sources');
    expect(res.status).toBe(200);
    expect(res.body.sources[0].secret_hash).toBeUndefined();
    expect(res.body.sources[0].webhook_path).toBe('/api/webhooks/tradingview/4');
    expect(res.body.receiver.enabled).toBe(false);
  });

  it('creates a TradingView definition and a source, and shows the secret once', async () => {
    const { app, repo, strategies } = admin();
    const res = await request(app).post('/tv/sources').send({
      name: 'EURUSD breakout',
      symbol: 'EURUSD',
      timeframe: '1hour',
      broker: 'mt5',
      size: 0.1,
    });
    expect(res.status).toBe(201);
    expect(strategies.createDefinition).toHaveBeenCalledWith(
      expect.objectContaining({
        rule_set: { engine: 'tradingview', sizing: { type: 'fixed', size: 0.1 }, risk: {} },
      })
    );
    expect(typeof res.body.secret).toBe('string');
    expect(JSON.parse(res.body.message_template).secret).toBe(res.body.secret);
    expect(repo.createSource.mock.calls[0][0].secret_hash).toBe(hashSecret(res.body.secret));
  });

  it('needs a size for a new definition', async () => {
    const { app } = admin();
    const res = await request(app)
      .post('/tv/sources')
      .send({ name: 'x', symbol: 'EURUSD', timeframe: '1hour' });
    expect(res.status).toBe(400);
  });

  it('refuses to attach a source to a rule-based definition', async () => {
    const { app, strategies } = admin();
    strategies.findDefinition.mockResolvedValue({ id: 3, rule_set: { entry: { all: [] } } });
    const res = await request(app).post('/tv/sources').send({ name: 'x', definition_id: 3 });
    expect(res.status).toBe(400);
  });

  it('updates a source', async () => {
    const { app, repo } = admin();
    const res = await request(app).patch('/tv/sources/4').send({ place_orders: true });
    expect(res.status).toBe(200);
    expect(repo.updateSource).toHaveBeenCalledWith(4, { place_orders: true });
  });

  it('replaces the secret', async () => {
    const { app, repo } = admin();
    const res = await request(app).post('/tv/sources/4/secret');
    expect(res.status).toBe(200);
    expect(repo.updateSource.mock.calls[0][1].secret_hash).toBe(hashSecret(res.body.secret));
  });
});
