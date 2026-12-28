'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api';
import { BROKERS_BY_PRIORITY } from '../../lib/brokerConnections';
import { errorMessage } from './DefinitionsPanel';

/**
 * TradingView alerts as strategy signals.
 *
 * A source is a webhook URL and a secret for one TradingView definition.
 * Paste the URL and the message into a TradingView alert; each alert then
 * becomes a signal of every running run of that definition (start one from
 * the Definitions list, on paper). A source records only until "Place
 * orders" is turned on, and orders still go through every gate of the
 * execution engine.
 */

interface Source {
  id: number;
  name: string;
  definition_id: number;
  definition_name: string;
  symbol: string;
  timeframe: string;
  broker: string;
  tv_ticker: string | null;
  enabled: boolean;
  place_orders: boolean;
  last_event_at: string | null;
  webhook_path: string;
}

interface Receiver {
  enabled: boolean;
  path: string;
  allowed_ips: string[] | 'any';
  max_age_seconds: number;
}

interface AuthNeeds {
  trading_token_required: boolean;
  mfa_required: boolean;
}

interface WebhookEvent {
  id: number;
  received_at: string;
  status: string;
  detail: string | null;
  signal: string | null;
  price: string | null;
  remote_ip: string | null;
}

/** What is shown once, after a source is made or its secret replaced. */
interface Reveal {
  sourceId: number;
  url: string;
  message: string;
}

const TIMEFRAMES = ['1min', '5min', '15min', '30min', '1hour', '4hour', '8hour', '1day'];

export interface SourceForm {
  name: string;
  symbol: string;
  timeframe: string;
  broker: string;
  secType: string;
  size: string;
  maxOrdersPerDay: string;
  tvTicker: string;
}

const initialForm: SourceForm = {
  name: '',
  symbol: '',
  timeframe: '1hour',
  broker: BROKERS_BY_PRIORITY[0],
  secType: 'CASH',
  size: '',
  maxOrdersPerDay: '4',
  tvTicker: '',
};

/** The request body for a new source, or the reasons it cannot be sent. */
export function buildSourcePayload(
  form: SourceForm
): { ok: true; payload: Record<string, unknown> } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!form.name.trim()) errors.push('Name is required.');
  if (!form.symbol.trim()) errors.push('Symbol is required.');
  const size = Number(form.size);
  if (!Number.isFinite(size) || size <= 0) {
    errors.push("Size must be a positive number, in the broker's units (shares, units or lots).");
  }
  const maxOrders = form.maxOrdersPerDay.trim() === '' ? 0 : Number(form.maxOrdersPerDay);
  if (!Number.isFinite(maxOrders) || maxOrders < 0) {
    errors.push('Max orders a day must be 0 or more.');
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    payload: {
      name: form.name.trim(),
      symbol: form.symbol.trim().toUpperCase(),
      timeframe: form.timeframe,
      broker: form.broker,
      sec_type: form.secType.trim().toUpperCase() || 'CASH',
      size,
      max_orders_per_day: maxOrders,
      tv_ticker: form.tvTicker.trim() || null,
    },
  };
}

/** The address TradingView should post to: this page's origin, which is the
 *  app's public address when it is opened through the reverse proxy. */
export function webhookUrl(path: string, origin: string): string {
  return `${origin.replace(/\/$/, '')}${path}`;
}

const STATUS_STYLE: Record<string, string> = {
  applied: 'text-green-700',
  received: 'text-gray-600',
  ignored: 'text-amber-700',
  rejected: 'text-red-700',
  failed: 'text-red-700',
};

export default function TradingViewPanel({ onCreated }: { onCreated?: () => void }) {
  const [sources, setSources] = useState<Source[]>([]);
  const [receiver, setReceiver] = useState<Receiver | null>(null);
  const [auth, setAuth] = useState<AuthNeeds | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<SourceForm>(initialForm);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [openEvents, setOpenEvents] = useState<number | null>(null);
  const [events, setEvents] = useState<WebhookEvent[]>([]);
  const [tradingToken, setTradingToken] = useState('');
  const [mfaCode, setMfaCode] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await apiFetch('/api/tradingview/sources');
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorMessage(body, res.status));
      setSources(body.sources ?? []);
      setReceiver(body.receiver ?? null);
      setAuth(body.auth ?? null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load TradingView sources');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const loadEvents = useCallback(async (sourceId: number) => {
    try {
      const res = await apiFetch(`/api/tradingview/sources/${sourceId}/events?limit=20`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorMessage(body, res.status));
      setEvents(body.events ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load alerts');
    }
  }, []);

  const showOnce = (sourceId: number, path: string, message: string) =>
    setReveal({ sourceId, url: webhookUrl(path, window.location.origin), message });

  const create = async () => {
    const built = buildSourcePayload(form);
    if (!built.ok) {
      setFormErrors(built.errors);
      return;
    }
    setFormErrors([]);
    setBusy(true);
    try {
      const res = await apiFetch('/api/tradingview/sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(built.payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorMessage(body, res.status));
      showOnce(body.source.id, body.source.webhook_path, body.message_template);
      setForm(initialForm);
      await load();
      onCreated?.();
    } catch (e) {
      setFormErrors([e instanceof Error ? e.message : 'Failed to create the source']);
    } finally {
      setBusy(false);
    }
  };

  const patch = async (source: Source, change: Record<string, unknown>) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (change.place_orders === true) {
      if (auth?.trading_token_required && tradingToken.trim()) {
        headers['X-Trading-Token'] = tradingToken.trim();
      }
      if (auth?.mfa_required && mfaCode.trim()) headers['X-MFA-Code'] = mfaCode.trim();
    }
    try {
      const res = await apiFetch(`/api/tradingview/sources/${source.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(change),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorMessage(body, res.status));
      setMfaCode('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update the source');
    }
  };

  const rotate = async (source: Source) => {
    if (
      !window.confirm(
        `Replace the secret of "${source.name}"? Alerts sending the old one stop working.`
      )
    ) {
      return;
    }
    try {
      const res = await apiFetch(`/api/tradingview/sources/${source.id}/secret`, {
        method: 'POST',
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorMessage(body, res.status));
      showOnce(source.id, source.webhook_path, body.message_template);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to replace the secret');
    }
  };

  const remove = async (source: Source) => {
    if (!window.confirm(`Delete "${source.name}" and its alert history? The definition stays.`)) {
      return;
    }
    try {
      const res = await apiFetch(`/api/tradingview/sources/${source.id}`, { method: 'DELETE' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorMessage(body, res.status));
      if (reveal?.sourceId === source.id) setReveal(null);
      if (openEvents === source.id) setOpenEvents(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to delete the source');
    }
  };

  const toggleEvents = (sourceId: number) => {
    if (openEvents === sourceId) {
      setOpenEvents(null);
      return;
    }
    setOpenEvents(sourceId);
    setEvents([]);
    loadEvents(sourceId);
  };

  const set = <K extends keyof SourceForm>(key: K, value: SourceForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const input = 'mt-1 w-full border border-gray-300 rounded px-3 py-2';

  return (
    <div className="bg-white p-6 rounded-lg shadow space-y-4">
      <div className="flex items-baseline justify-between">
        <h2 className="text-lg font-semibold">TradingView alerts</h2>
        <button type="button" onClick={load} className="text-xs text-blue-600 hover:text-blue-800">
          Refresh
        </button>
      </div>

      <p className="text-sm text-gray-600">
        Send alerts from a TradingView chart or Pine strategy to the app. Each alert becomes a
        signal of every running run of its definition. A source records only until you turn on Place
        orders, and orders go through the same limits and kill switch as any strategy. These
        definitions can trade on paper only.
      </p>

      {receiver && !receiver.enabled && (
        <div className="text-sm text-amber-800 bg-amber-50 p-3 rounded border border-amber-200">
          The receiver is off, so TradingView&apos;s alerts are refused. Turn on{' '}
          <strong>TradingView alerts</strong> in Settings, Strategies.
        </div>
      )}
      {receiver?.allowed_ips === 'any' && (
        <div className="text-sm text-amber-800 bg-amber-50 p-3 rounded border border-amber-200">
          Alerts are accepted from any address. Set TradingView sender addresses in Settings to
          TradingView&apos;s published list.
        </div>
      )}
      {error && (
        <div className="text-sm text-amber-700 bg-amber-50 p-3 rounded border border-amber-200">
          {error}
        </div>
      )}

      {reveal && (
        <div className="text-sm bg-blue-50 border border-blue-200 rounded p-3 space-y-2">
          <p className="font-medium">
            Copy these into the TradingView alert now. The secret is shown only once.
          </p>
          <label className="block">
            <span className="text-xs text-gray-700">Webhook URL</span>
            <input readOnly value={reveal.url} className={`${input} bg-white font-mono text-xs`} />
          </label>
          <label className="block">
            <span className="text-xs text-gray-700">
              Message (for a price alert, replace {'{{strategy.market_position}}'} with long, short
              or flat)
            </span>
            <textarea
              readOnly
              value={reveal.message}
              rows={8}
              className={`${input} bg-white font-mono text-xs`}
            />
          </label>
          <p className="text-xs text-gray-600">
            The URL must be the app&apos;s public HTTPS address on port 443. TradingView needs
            two-factor authentication on your account to send webhooks.
          </p>
          <button
            type="button"
            onClick={() => setReveal(null)}
            className="text-xs px-2 py-1 border border-gray-400 rounded"
          >
            Done
          </button>
        </div>
      )}

      {sources.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs sm:text-sm">
            <thead className="text-left text-gray-600 border-b">
              <tr>
                <th className="py-2 pr-3 font-medium">Source</th>
                <th className="py-2 pr-3 font-medium">Definition</th>
                <th className="py-2 pr-3 font-medium">Instrument</th>
                <th className="py-2 pr-3 font-medium">On</th>
                <th className="py-2 pr-3 font-medium">Orders</th>
                <th className="py-2 pr-3 font-medium">Last alert</th>
                <th className="py-2 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {sources.map((s) => (
                <React.Fragment key={s.id}>
                  <tr className="hover:bg-gray-50">
                    <td className="py-2 pr-3 font-medium">{s.name}</td>
                    <td className="py-2 pr-3 text-gray-700">
                      #{s.definition_id} {s.definition_name}
                    </td>
                    <td className="py-2 pr-3 text-gray-700">
                      {s.symbol} {s.tv_ticker ? `(${s.tv_ticker})` : ''} on {s.broker}
                    </td>
                    <td className="py-2 pr-3">
                      <input
                        type="checkbox"
                        aria-label={`Accept alerts for ${s.name}`}
                        checked={s.enabled}
                        onChange={(e) => patch(s, { enabled: e.target.checked })}
                      />
                    </td>
                    <td className="py-2 pr-3">
                      <select
                        aria-label={`Orders for ${s.name}`}
                        value={s.place_orders ? 'place' : 'record'}
                        onChange={(e) => patch(s, { place_orders: e.target.value === 'place' })}
                        className="border border-gray-300 rounded px-1 py-0.5 bg-white"
                      >
                        <option value="record">Record only</option>
                        <option value="place">Place orders</option>
                      </select>
                    </td>
                    <td className="py-2 pr-3 text-gray-700 whitespace-nowrap">
                      {s.last_event_at ? new Date(s.last_event_at).toLocaleString() : 'none yet'}
                    </td>
                    <td className="py-2 text-right whitespace-nowrap space-x-2">
                      <button
                        type="button"
                        onClick={() => toggleEvents(s.id)}
                        className="text-xs text-blue-600 hover:text-blue-800"
                      >
                        {openEvents === s.id ? 'Hide alerts' : 'Alerts'}
                      </button>
                      <button
                        type="button"
                        onClick={() => rotate(s)}
                        className="text-xs text-blue-600 hover:text-blue-800"
                      >
                        New secret
                      </button>
                      <button
                        type="button"
                        onClick={() => remove(s)}
                        className="text-xs text-red-600 hover:text-red-800"
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                  {openEvents === s.id && (
                    <tr>
                      <td colSpan={7} className="py-2 bg-gray-50">
                        {events.length === 0 ? (
                          <p className="text-xs text-gray-500 px-2">No alerts received yet.</p>
                        ) : (
                          <table className="w-full text-xs">
                            <thead className="text-left text-gray-600">
                              <tr>
                                <th className="px-2 py-1 font-medium">Received</th>
                                <th className="px-2 py-1 font-medium">Status</th>
                                <th className="px-2 py-1 font-medium">Signal</th>
                                <th className="px-2 py-1 font-medium">Price</th>
                                <th className="px-2 py-1 font-medium">What happened</th>
                              </tr>
                            </thead>
                            <tbody>
                              {events.map((ev) => (
                                <tr key={ev.id}>
                                  <td className="px-2 py-1 whitespace-nowrap">
                                    {new Date(ev.received_at).toLocaleString()}
                                  </td>
                                  <td className={`px-2 py-1 ${STATUS_STYLE[ev.status] ?? ''}`}>
                                    {ev.status}
                                  </td>
                                  <td className="px-2 py-1">{ev.signal ?? ''}</td>
                                  <td className="px-2 py-1">{ev.price ?? ''}</td>
                                  <td className="px-2 py-1 text-gray-700">{ev.detail ?? ''}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(auth?.trading_token_required || auth?.mfa_required) && sources.length > 0 && (
        <div className="flex flex-wrap gap-3 text-xs text-gray-700 items-end">
          <span>Turning on Place orders needs:</span>
          {auth.trading_token_required && (
            <input
              type="password"
              value={tradingToken}
              onChange={(e) => setTradingToken(e.target.value)}
              placeholder="Trading token"
              aria-label="Trading token"
              className="border border-gray-300 rounded px-2 py-1"
            />
          )}
          {auth.mfa_required && (
            <input
              type="text"
              inputMode="numeric"
              value={mfaCode}
              onChange={(e) => setMfaCode(e.target.value)}
              placeholder="MFA code"
              aria-label="MFA code"
              className="border border-gray-300 rounded px-2 py-1 w-24"
            />
          )}
        </div>
      )}

      <details className="border-t pt-4">
        <summary className="cursor-pointer text-sm font-medium text-gray-800">New source</summary>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mt-3">
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Name</span>
            <input
              value={form.name}
              onChange={(e) => set('name', e.target.value)}
              placeholder="EURUSD breakout (Pine)"
              className={input}
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Symbol at the broker</span>
            <input
              value={form.symbol}
              onChange={(e) => set('symbol', e.target.value)}
              placeholder="EURUSD"
              className={`${input} uppercase`}
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Broker</span>
            <select
              value={form.broker}
              onChange={(e) => set('broker', e.target.value)}
              className={`${input} bg-white`}
            >
              {BROKERS_BY_PRIORITY.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Chart timeframe</span>
            <select
              value={form.timeframe}
              onChange={(e) => set('timeframe', e.target.value)}
              className={`${input} bg-white`}
            >
              {TIMEFRAMES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Security type</span>
            <input
              value={form.secType}
              onChange={(e) => set('secType', e.target.value)}
              placeholder="CASH / CFD / STK…"
              className={`${input} uppercase`}
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Size per order</span>
            <input
              value={form.size}
              onChange={(e) => set('size', e.target.value)}
              placeholder="0.1"
              inputMode="decimal"
              title="In the broker's units: shares, units, or lots on MT5."
              className={input}
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Max orders a day</span>
            <input
              value={form.maxOrdersPerDay}
              onChange={(e) => set('maxOrdersPerDay', e.target.value)}
              inputMode="numeric"
              className={input}
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium text-gray-700">TradingView ticker (optional)</span>
            <input
              value={form.tvTicker}
              onChange={(e) => set('tvTicker', e.target.value)}
              placeholder="OANDA:SPX500USD"
              title="Only needed when TradingView's ticker differs from the broker's symbol, beyond the exchange prefix."
              className={input}
            />
          </label>
        </div>
        {formErrors.length > 0 && (
          <ul className="mt-3 text-sm text-red-700 list-disc pl-5">
            {formErrors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
        <button
          type="button"
          onClick={create}
          disabled={busy}
          className="mt-3 text-sm px-3 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:bg-gray-400"
        >
          {busy ? 'Creating…' : 'Create source and definition'}
        </button>
      </details>
    </div>
  );
}
