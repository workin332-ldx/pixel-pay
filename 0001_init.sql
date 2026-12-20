CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  public_token TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  steam_login TEXT NOT NULL,
  amount_kop INTEGER NOT NULL,
  fee_kop INTEGER NOT NULL,
  total_kop INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'RUB',
  method TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('CREATED','PENDING_PAYMENT','PAID','PROCESSING','COMPLETED','FAILED','REFUNDED','CANCELLED')),
  provider_payment_id TEXT,
  fulfillment_ref TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  paid_at TEXT
);
-- один платёж провайдера не может относиться к двум заказам
CREATE UNIQUE INDEX IF NOT EXISTS ux_orders_payment ON orders(provider_payment_id) WHERE provider_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_orders_status ON orders(status);
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS ix_events_order ON order_events(order_id);
CREATE TABLE IF NOT EXISTS webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (provider, event_id)
);
