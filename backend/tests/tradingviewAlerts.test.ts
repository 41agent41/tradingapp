/**
 * The pure rules for TradingView webhook alerts: the message, the secret,
 * the sender address and the ticker.
 */
import {
  hashSecret,
  ipAllowed,
  isTradingViewRuleSet,
  messageTemplate,
  newSecret,
  normaliseTicker,
  parseAlert,
  parseIpList,
  secretMatches,
  staleReason,
  tickerMatches,
  TRADINGVIEW_IPS,
  webhookIpList,
} from '../src/services/tradingviewAlerts.js';

const good = {
  secret: 's',
  ticker: 'OANDA:EURUSD',
  signal: 'long',
  price: '1.0912',
  time: '2026-12-28T03:00:00Z',
};

describe('parseAlert', () => {
  it('reads a Pine strategy message', () => {
    const r = parseAlert({ ...good, comment: 'breakout', stop: 1.085 });
    expect(r).toEqual({
      ok: true,
      alert: {
        signal: 'long',
        ticker: 'OANDA:EURUSD',
        price: 1.0912,
        time: '2026-12-28T03:00:00.000Z',
        stop: 1.085,
        comment: 'breakout',
      },
    });
  });

  it('accepts any case of long, short and flat', () => {
    for (const signal of ['LONG', 'Short', 'flat']) {
      expect(parseAlert({ ...good, signal }).ok).toBe(true);
    }
  });

  it('refuses buy and sell, which are ambiguous', () => {
    for (const signal of ['buy', 'sell', '', undefined]) {
      const r = parseAlert({ ...good, signal });
      expect(r.ok).toBe(false);
    }
  });

  it('refuses a non-object, a bad price, a bad time and a bad stop', () => {
    expect(parseAlert('long').ok).toBe(false);
    expect(parseAlert([good]).ok).toBe(false);
    expect(parseAlert({ ...good, price: '-1' }).ok).toBe(false);
    expect(parseAlert({ ...good, price: '{{close}}' }).ok).toBe(false);
    expect(parseAlert({ ...good, time: '{{timenow}}' }).ok).toBe(false);
    expect(parseAlert({ ...good, stop: 'abc' }).ok).toBe(false);
    expect(parseAlert({ ...good, ticker: '' }).ok).toBe(false);
  });

  it('treats an empty stop or comment as none', () => {
    const r = parseAlert({ ...good, stop: '', comment: '  ' });
    expect(r.ok && r.alert.stop).toBeNull();
    expect(r.ok && r.alert.comment).toBeNull();
  });
});

describe('secrets', () => {
  it('matches only the secret that was hashed', () => {
    const secret = newSecret();
    const hash = hashSecret(secret);
    expect(hash).toHaveLength(64);
    expect(secretMatches(secret, hash)).toBe(true);
    expect(secretMatches(`${secret}x`, hash)).toBe(false);
    expect(secretMatches(undefined, hash)).toBe(false);
    expect(secretMatches('', hash)).toBe(false);
  });

  it('makes a different secret each time', () => {
    expect(newSecret()).not.toBe(newSecret());
  });
});

describe('sender address', () => {
  it("defaults to TradingView's published list", () => {
    expect(parseIpList('')).toEqual([...TRADINGVIEW_IPS]);
    expect(parseIpList(undefined)).toEqual([...TRADINGVIEW_IPS]);
  });

  it('allows a listed address, also as an IPv4-mapped IPv6 address', () => {
    const list = parseIpList('');
    expect(ipAllowed('52.89.214.238', list)).toBe(true);
    expect(ipAllowed('::ffff:52.89.214.238', list)).toBe(true);
    expect(ipAllowed('10.0.0.5', list)).toBe(false);
    expect(ipAllowed('', list)).toBe(false);
  });

  it("lets 'any' through", () => {
    expect(ipAllowed('10.0.0.5', parseIpList('any'))).toBe(true);
  });

  it('validates the setting', () => {
    expect(webhookIpList('')).toBeNull();
    expect(webhookIpList('any')).toBeNull();
    expect(webhookIpList('52.89.214.238, 10.0.0.1')).toBeNull();
    expect(webhookIpList('52.89.214.238, tradingview.com')).toMatch(/not an IP/);
  });
});

describe('ticker', () => {
  it('compares bare tickers when the source names none', () => {
    expect(normaliseTicker('OANDA:EUR/USD')).toBe('EURUSD');
    expect(tickerMatches('FX:EURUSD', 'EUR_USD', null)).toBe(true);
    expect(tickerMatches('FX:GBPUSD', 'EUR_USD', null)).toBe(false);
  });

  it("requires the source's exact ticker when it names one", () => {
    expect(tickerMatches('OANDA:SPX500USD', 'US500', 'oanda:spx500usd')).toBe(true);
    expect(tickerMatches('FOREXCOM:SPX500', 'US500', 'OANDA:SPX500USD')).toBe(false);
  });
});

describe('staleReason', () => {
  const now = Date.parse('2026-12-28T03:01:00Z');
  it('accepts a fresh alert and refuses an old or future one', () => {
    expect(staleReason('2026-12-28T03:00:30Z', now, 60)).toBeNull();
    expect(staleReason('2026-12-28T02:59:00Z', now, 60)).toMatch(/120s old/);
    expect(staleReason('2026-12-28T03:03:00Z', now, 60)).toMatch(/future/);
  });
});

describe('rule set and template', () => {
  it('recognises a TradingView rule set', () => {
    expect(isTradingViewRuleSet({ engine: 'TradingView' })).toBe(true);
    expect(isTradingViewRuleSet({ engine: 'jesse' })).toBe(false);
    expect(isTradingViewRuleSet(null)).toBe(false);
  });

  it('builds a message template carrying the secret', () => {
    const t = JSON.parse(messageTemplate('abc'));
    expect(t.secret).toBe('abc');
    expect(t.signal).toBe('{{strategy.market_position}}');
    expect(t.time).toBe('{{timenow}}');
  });
});
