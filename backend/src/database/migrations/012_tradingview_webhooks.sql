-- TradingView webhook alerts as a strategy's signals.
--
-- A source gives one strategy definition (rule_set engine 'tradingview') a
-- webhook URL and a secret. Alerts sent to it become signals of every running
-- run of that definition, and go through the execution engine like any other
-- signal when the source allows orders. Only the secret's SHA-256 is kept.
CREATE TABLE IF NOT EXISTS tv_webhook_sources (
    id BIGSERIAL PRIMARY KEY,
    name VARCHAR(128) NOT NULL,
    definition_id BIGINT NOT NULL REFERENCES strategy_definitions(id) ON DELETE CASCADE,
    secret_hash CHAR(64) NOT NULL,
    -- When set, the alert's ticker must be exactly this (e.g. OANDA:XAUUSD);
    -- otherwise it must match the definition's symbol, exchange prefix aside.
    tv_ticker VARCHAR(64),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    -- False: alerts are recorded as signals and nothing is sent to a broker.
    place_orders BOOLEAN NOT NULL DEFAULT FALSE,
    last_event_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tv_webhook_sources_definition
    ON tv_webhook_sources (definition_id);

-- Every alert that reached a source, accepted or not, and what became of it.
-- `outcome` holds one entry per run the alert was applied to.
CREATE TABLE IF NOT EXISTS tv_webhook_events (
    id BIGSERIAL PRIMARY KEY,
    source_id BIGINT NOT NULL REFERENCES tv_webhook_sources(id) ON DELETE CASCADE,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    remote_ip VARCHAR(64),
    -- received → applied | ignored | failed, or rejected at the door.
    status VARCHAR(16) NOT NULL,
    detail TEXT,
    signal VARCHAR(8),
    ticker VARCHAR(64),
    price NUMERIC(24,10),
    alert_time TIMESTAMPTZ,
    -- The message without its secret.
    body JSONB,
    outcome JSONB,
    processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_tv_webhook_events_source
    ON tv_webhook_events (source_id, received_at DESC);
