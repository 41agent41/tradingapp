/**
 * Tests for the TradingView alerts panel: the form's checks, the one-time
 * reveal of the URL and message, and the record-only / place-orders switch.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TradingViewPanel, {
  buildSourcePayload,
  webhookUrl,
} from '../app/components/systematic/TradingViewPanel';

const SOURCE = {
  id: 4,
  name: 'EURUSD breakout',
  definition_id: 9,
  definition_name: 'EURUSD breakout',
  symbol: 'EURUSD',
  timeframe: '1hour',
  broker: 'mt5',
  tv_ticker: null,
  enabled: true,
  place_orders: false,
  last_event_at: null,
  webhook_path: '/api/webhooks/tradingview/4',
};

type Handler = (url: string, init?: RequestInit) => { status: number; body: unknown };

function mockApi(handler: Handler) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const { status, body } = handler(String(url), init);
    return new Response(JSON.stringify(body), { status });
  });
  global.fetch = fetchMock as any;
  return fetchMock;
}

const listBody = (overrides: Record<string, unknown> = {}) => ({
  sources: [SOURCE],
  receiver: {
    enabled: true,
    path: '/api/webhooks/tradingview',
    allowed_ips: ['1.2.3.4'],
    max_age_seconds: 60,
  },
  auth: { trading_token_required: false, mfa_required: false },
  ...overrides,
});

beforeEach(() => {
  process.env.NEXT_PUBLIC_API_URL = 'https://api.test';
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('buildSourcePayload', () => {
  const form = {
    name: 'x',
    symbol: 'eurusd',
    timeframe: '1hour',
    broker: 'mt5',
    secType: 'cash',
    size: '0.1',
    maxOrdersPerDay: '4',
    tvTicker: '',
  };

  it('builds the request', () => {
    const built = buildSourcePayload(form);
    expect(built).toEqual({
      ok: true,
      payload: {
        name: 'x',
        symbol: 'EURUSD',
        timeframe: '1hour',
        broker: 'mt5',
        sec_type: 'CASH',
        size: 0.1,
        max_orders_per_day: 4,
        tv_ticker: null,
      },
    });
  });

  it('needs a name, a symbol and a positive size', () => {
    const built = buildSourcePayload({ ...form, name: ' ', symbol: '', size: '0' });
    expect(built.ok).toBe(false);
    expect(!built.ok && built.errors).toHaveLength(3);
  });
});

describe('webhookUrl', () => {
  it('joins the origin and the path', () => {
    expect(webhookUrl('/api/webhooks/tradingview/4', 'https://trading.example.com/')).toBe(
      'https://trading.example.com/api/webhooks/tradingview/4'
    );
  });
});

describe('TradingViewPanel', () => {
  it('lists sources and says when the receiver is off', async () => {
    mockApi(() => ({
      status: 200,
      body: listBody({ receiver: { enabled: false, allowed_ips: [] } }),
    }));
    render(<TradingViewPanel />);
    expect(await screen.findByText('EURUSD breakout', { selector: 'td' })).toBeTruthy();
    expect(screen.getByText(/The receiver is off/)).toBeTruthy();
  });

  it('shows the URL and message once after creating a source', async () => {
    const fetchMock = mockApi((url, init) => {
      if (url.endsWith('/api/tradingview/sources') && init?.method === 'POST') {
        return {
          status: 201,
          body: { source: SOURCE, secret: 's3cret', message_template: '{"secret":"s3cret"}' },
        };
      }
      return { status: 200, body: listBody({ sources: [] }) };
    });
    render(<TradingViewPanel />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText('EURUSD breakout (Pine)'), {
      target: { value: 'EURUSD breakout' },
    });
    fireEvent.change(screen.getByPlaceholderText('EURUSD'), { target: { value: 'EURUSD' } });
    fireEvent.change(screen.getByPlaceholderText('0.1'), { target: { value: '0.1' } });
    fireEvent.click(screen.getByText('Create source and definition'));
    expect(await screen.findByDisplayValue('{"secret":"s3cret"}')).toBeTruthy();
    expect(
      screen.getByDisplayValue(`${window.location.origin}/api/webhooks/tradingview/4`)
    ).toBeTruthy();
  });

  it('turns on orders with the step-up headers', async () => {
    const fetchMock = mockApi((url, init) => {
      if (init?.method === 'PATCH') return { status: 200, body: { source: SOURCE } };
      return {
        status: 200,
        body: listBody({ auth: { trading_token_required: false, mfa_required: true } }),
      };
    });
    render(<TradingViewPanel />);
    const select = await screen.findByLabelText('Orders for EURUSD breakout');
    fireEvent.change(screen.getByLabelText('MFA code'), { target: { value: '123456' } });
    fireEvent.change(select, { target: { value: 'place' } });
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([, init]) => (init as RequestInit)?.method === 'PATCH')
      ).toBe(true)
    );
    const [url, init] = fetchMock.mock.calls.find(
      ([, i]) => (i as RequestInit)?.method === 'PATCH'
    )!;
    expect(String(url)).toContain('/api/tradingview/sources/4');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ place_orders: true });
    expect(new Headers((init as RequestInit).headers).get('X-MFA-Code')).toBe('123456');
  });
});
