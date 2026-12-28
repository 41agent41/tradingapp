/**
 * TradingViewProcessor: an accepted alert becomes a signal of every running
 * run of its definition, in order, and only places orders when allowed.
 */
import { TradingViewProcessor, type ProcessorDeps } from '../src/services/tradingviewProcessor.js';
import type { ActiveRun } from '../src/services/strategyRepository.js';
import type { TradingViewAlert } from '../src/services/tradingviewAlerts.js';

const NOW = Date.parse('2026-12-28T03:00:10Z');

function run(id: number, overrides: Partial<ActiveRun> = {}): ActiveRun {
  return {
    id,
    definition_id: 9,
    broker: 'mt5',
    broker_account: `demo${id}`,
    native_symbol: null,
    run_group_id: null,
    account_mode: 'paper',
    symbol: 'EURUSD',
    sec_type: 'CASH',
    exchange: 'IDEALPRO',
    currency: 'USD',
    timeframe: '1hour',
    rule_set: { engine: 'tradingview' },
    sizing: { type: 'fixed', size: 0.1 },
    risk: {},
    ...overrides,
  };
}

const alert: TradingViewAlert = {
  signal: 'long',
  ticker: 'OANDA:EURUSD',
  price: 1.09,
  time: '2026-12-28T03:00:00.000Z',
  stop: null,
  comment: null,
};

function makeDeps(overrides: Partial<ProcessorDeps> = {}): ProcessorDeps {
  return {
    runsForDefinition: jest.fn().mockResolvedValue([run(1)]),
    applyExternalSignal: jest.fn().mockResolvedValue({
      inserted: true,
      signalId: 3,
      execution: {
        placed: true,
        orderAuditId: 11,
        action: 'BUY',
        quantity: 0.1,
        stopLoss: null,
        ibBody: {},
      },
    }),
    finishEvent: jest.fn().mockResolvedValue(undefined),
    maxAgeSeconds: () => 60,
    runnerEnabled: () => true,
    now: () => NOW,
    ...overrides,
  };
}

const source = (placeOrders: boolean) => ({
  id: 4,
  name: 'EURUSD breakout',
  definition_id: 9,
  place_orders: placeOrders,
});

describe('TradingViewProcessor', () => {
  it('applies the alert to every running run and records the outcome', async () => {
    const deps = makeDeps({
      runsForDefinition: jest.fn().mockResolvedValue([run(1), run(2)]),
    });
    await new TradingViewProcessor(deps).process({ eventId: 8, source: source(true), alert });
    expect(deps.applyExternalSignal).toHaveBeenCalledTimes(2);
    expect(deps.applyExternalSignal).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1 }),
      expect.objectContaining({ signal: 'long', price: 1.09, execute: true })
    );
    const [id, status, detail, outcome] = (deps.finishEvent as jest.Mock).mock.calls[0];
    expect(id).toBe(8);
    expect(status).toBe('applied');
    expect(detail).toMatch(/2 orders placed/);
    expect(outcome[0]).toEqual(
      expect.objectContaining({
        run_id: 1,
        placed: true,
        order_audit_id: 11,
        connection: 'mt5:demo1',
      })
    );
  });

  it('records only when the source does not place orders', async () => {
    const deps = makeDeps({
      applyExternalSignal: jest
        .fn()
        .mockResolvedValue({ inserted: true, signalId: 3, execution: null }),
    });
    await new TradingViewProcessor(deps).process({ eventId: 8, source: source(false), alert });
    expect(deps.applyExternalSignal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ execute: false })
    );
    const outcome = (deps.finishEvent as jest.Mock).mock.calls[0][3];
    expect(outcome[0].reason).toMatch(/does not place orders/);
  });

  it('does not trade while the runner is off', async () => {
    const deps = makeDeps({
      runnerEnabled: () => false,
      applyExternalSignal: jest
        .fn()
        .mockResolvedValue({ inserted: true, signalId: 3, execution: null }),
    });
    await new TradingViewProcessor(deps).process({ eventId: 8, source: source(true), alert });
    expect(deps.applyExternalSignal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ execute: false })
    );
    expect((deps.finishEvent as jest.Mock).mock.calls[0][3][0].reason).toMatch(/runner is off/);
  });

  it('ignores a stale alert without touching any run', async () => {
    const deps = makeDeps({ now: () => NOW + 10 * 60_000 });
    await new TradingViewProcessor(deps).process({ eventId: 8, source: source(true), alert });
    expect(deps.runsForDefinition).not.toHaveBeenCalled();
    expect(deps.finishEvent).toHaveBeenCalledWith(8, 'ignored', expect.stringMatching(/old/), null);
  });

  it('ignores an alert when no run is going', async () => {
    const deps = makeDeps({ runsForDefinition: jest.fn().mockResolvedValue([]) });
    await new TradingViewProcessor(deps).process({ eventId: 8, source: source(true), alert });
    expect(deps.finishEvent).toHaveBeenCalledWith(
      8,
      'ignored',
      expect.stringMatching(/no running run/),
      null
    );
  });

  it('marks the event failed when every run fails, and keeps the reason', async () => {
    const deps = makeDeps({
      applyExternalSignal: jest.fn().mockRejectedValue(new Error('venue down')),
    });
    await new TradingViewProcessor(deps).process({ eventId: 8, source: source(true), alert });
    const [, status, detail, outcome] = (deps.finishEvent as jest.Mock).mock.calls[0];
    expect(status).toBe('failed');
    expect(detail).toMatch(/venue down/);
    expect(outcome[0].error).toBe('venue down');
  });

  it('handles one source in arrival order', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const deps = makeDeps({
      applyExternalSignal: jest.fn().mockImplementation(async (_run, input) => {
        order.push(`start ${input.signal}`);
        if (input.signal === 'long') await gate;
        order.push(`end ${input.signal}`);
        return { inserted: true, signalId: 1, execution: null };
      }),
    });
    const p = new TradingViewProcessor(deps);
    const first = p.enqueue({ eventId: 1, source: source(true), alert });
    const second = p.enqueue({
      eventId: 2,
      source: source(true),
      alert: { ...alert, signal: 'flat' },
    });
    await new Promise((r) => setImmediate(r));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['start long', 'end long', 'start flat', 'end flat']);
  });
});
