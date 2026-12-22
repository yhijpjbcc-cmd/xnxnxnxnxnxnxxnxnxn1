-- ============================================================================
-- صدى العراق — R29.0 — PostgreSQL schema (initial migration)
-- ----------------------------------------------------------------------------
-- Design notes:
--  * Every table carries the promoted columns the application filters and sorts
--    by, plus `extra jsonb` that holds the complete original record. The columns
--    are the query surface; `extra` is the lossless copy so nothing is lost when
--    a legacy row has fields this schema does not know about yet.
--  * Money: `*_units` are the legacy accounting units (1 USD = 1250 units, fixed
--    by config.json exchangeRate). `*_iqd` and `*_usd` are the customer-facing
--    amounts kept for reporting only.
--  * No extensions are required (no pgcrypto/citext) so the schema applies to a
--    plain Railway Postgres instance.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Users, wallets, balances
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  username        text PRIMARY KEY,
  name            text,
  email           text,
  email_verified  boolean NOT NULL DEFAULT false,
  password_hash   text,
  role            text NOT NULL DEFAULT 'user',
  balance_units   numeric(18,4) NOT NULL DEFAULT 0,
  level           text,
  phone           text,
  telegram        text,
  banned          boolean NOT NULL DEFAULT false,
  ban_reason      text,
  total_spent     numeric(18,4) NOT NULL DEFAULT 0,
  total_orders    integer NOT NULL DEFAULT 0,
  joined_at       timestamptz,
  last_login_at   timestamptz,
  created_at      timestamptz DEFAULT now(),
  updated_at      timestamptz DEFAULT now(),
  extra           jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_uq ON users (lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uq
  ON users (lower(email)) WHERE email IS NOT NULL AND email <> '';
CREATE INDEX IF NOT EXISTS users_created_idx ON users (created_at DESC);
CREATE INDEX IF NOT EXISTS users_joined_idx ON users (joined_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS users_banned_idx ON users (banned) WHERE banned;
CREATE INDEX IF NOT EXISTS users_role_idx ON users (role);

-- Canonical wallet balance. Kept in lockstep with users.balance_units by the
-- projection layer inside the same transaction, so both stay consistent.
CREATE TABLE IF NOT EXISTS wallets (
  username       text PRIMARY KEY,
  balance_units  numeric(18,4) NOT NULL DEFAULT 0,
  currency       text NOT NULL DEFAULT 'USD',
  updated_at     timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wallet_ledger (
  id             text PRIMARY KEY,
  username       text NOT NULL,
  delta_units    numeric(18,4) NOT NULL,
  balance_after  numeric(18,4),
  kind           text NOT NULL DEFAULT 'adjustment',
  reason         text,
  source         text,
  order_id       text,
  payment_id     text,
  actor          text,
  created_at     timestamptz DEFAULT now(),
  extra          jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS wallet_ledger_user_time_idx ON wallet_ledger (username, created_at DESC);
CREATE INDEX IF NOT EXISTS wallet_ledger_created_idx ON wallet_ledger (created_at DESC);
CREATE INDEX IF NOT EXISTS wallet_ledger_order_idx ON wallet_ledger (order_id) WHERE order_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Catalog
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS catalog_categories (
  key              text PRIMARY KEY,
  name             text NOT NULL,
  platform         text,
  platform_scope   text,
  platforms        text[] NOT NULL DEFAULT '{}',
  global_section   boolean NOT NULL DEFAULT false,
  pinned           boolean NOT NULL DEFAULT false,
  pin_scope        text,
  pinned_platform  text,
  image            text,
  image_preset     text,
  keep_empty       boolean NOT NULL DEFAULT false,
  sort_index       integer,
  created_at       timestamptz,
  updated_at       timestamptz DEFAULT now(),
  extra            jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS catalog_categories_scope_idx ON catalog_categories (platform_scope);
CREATE INDEX IF NOT EXISTS catalog_categories_platform_idx ON catalog_categories (platform);
CREATE INDEX IF NOT EXISTS catalog_categories_name_lower_idx ON catalog_categories (lower(name));
CREATE INDEX IF NOT EXISTS catalog_categories_global_idx ON catalog_categories (global_section) WHERE global_section;

CREATE TABLE IF NOT EXISTS catalog_services (
  id                  text PRIMARY KEY,
  source              text NOT NULL DEFAULT 'services',
  provider_id         text,
  provider_service_id text,
  name                text NOT NULL DEFAULT '',
  category_key        text,
  category_name       text,
  platform            text,
  rate_per_1000       numeric(18,6),
  price_units         numeric(18,6),
  min_qty             integer,
  max_qty             integer,
  active              boolean NOT NULL DEFAULT true,
  public_visible      boolean NOT NULL DEFAULT true,
  description         text,
  sort_index          integer,
  created_at          timestamptz,
  updated_at          timestamptz DEFAULT now(),
  extra               jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS catalog_services_category_idx ON catalog_services (category_key);
CREATE INDEX IF NOT EXISTS catalog_services_platform_idx ON catalog_services (platform);
CREATE INDEX IF NOT EXISTS catalog_services_active_idx ON catalog_services (active, public_visible);
CREATE INDEX IF NOT EXISTS catalog_services_name_lower_idx ON catalog_services (lower(name));
CREATE INDEX IF NOT EXISTS catalog_services_provider_idx ON catalog_services (provider_id, provider_service_id);
CREATE INDEX IF NOT EXISTS catalog_services_source_idx ON catalog_services (source);

CREATE TABLE IF NOT EXISTS providers (
  id             text PRIMARY KEY,
  name           text,
  url            text,
  key_encrypted  text,
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz DEFAULT now(),
  updated_at     timestamptz DEFAULT now(),
  extra          jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS orders (
  id                 text PRIMARY KEY,
  site_order_id      text,
  username           text NOT NULL,
  service_id         text,
  service_name       text,
  category           text,
  quantity           integer,
  link               text,
  status             text NOT NULL DEFAULT 'pending',
  charge_units       numeric(18,4) NOT NULL DEFAULT 0,
  charge_iqd         numeric(18,4),
  charge_usd         numeric(18,4),
  provider_id        text,
  provider_order_id  text,
  provider_cost_usd  numeric(18,6),
  refund_units       numeric(18,4) NOT NULL DEFAULT 0,
  created_at         timestamptz DEFAULT now(),
  updated_at         timestamptz,
  extra              jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS orders_user_created_idx ON orders (username, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_status_created_idx ON orders (status, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_created_idx ON orders (created_at DESC);
CREATE INDEX IF NOT EXISTS orders_site_order_idx ON orders (site_order_id);
CREATE INDEX IF NOT EXISTS orders_service_idx ON orders (service_id);
CREATE INDEX IF NOT EXISTS orders_provider_idx ON orders (provider_id, provider_order_id);

-- ---------------------------------------------------------------------------
-- Payments and refunds
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payments (
  id            text PRIMARY KEY,
  username      text,
  amount_iqd    numeric(18,4),
  amount_usd    numeric(18,4),
  method        text,
  status        text NOT NULL DEFAULT 'pending',
  sender_name   text,
  sender_phone  text,
  reference     text,
  note          text,
  created_at    timestamptz DEFAULT now(),
  decided_at    timestamptz,
  decided_by    text,
  extra         jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS payments_user_created_idx ON payments (username, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_status_created_idx ON payments (status, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_created_idx ON payments (created_at DESC);

CREATE TABLE IF NOT EXISTS refunds (
  id            text PRIMARY KEY,
  order_id      text,
  username      text,
  amount_units  numeric(18,4) NOT NULL DEFAULT 0,
  amount_iqd    numeric(18,4),
  reason        text,
  status        text NOT NULL DEFAULT 'pending',
  created_at    timestamptz DEFAULT now(),
  decided_at    timestamptz,
  decided_by    text,
  extra         jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS refunds_user_created_idx ON refunds (username, created_at DESC);
CREATE INDEX IF NOT EXISTS refunds_order_idx ON refunds (order_id);
CREATE INDEX IF NOT EXISTS refunds_status_created_idx ON refunds (status, created_at DESC);

-- ---------------------------------------------------------------------------
-- Support chats
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS support_chats (
  id               text PRIMARY KEY,
  username         text,
  status           text NOT NULL DEFAULT 'open',
  last_message_at  timestamptz,
  unread_admin     integer NOT NULL DEFAULT 0,
  unread_user      integer NOT NULL DEFAULT 0,
  created_at       timestamptz DEFAULT now(),
  updated_at       timestamptz DEFAULT now(),
  extra            jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS support_chats_status_idx ON support_chats (status, last_message_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS support_chats_user_idx ON support_chats (username, last_message_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS support_messages (
  id             text PRIMARY KEY,
  chat_id        text NOT NULL,
  username       text,
  sender_role    text NOT NULL DEFAULT 'user',
  body           text,
  created_at     timestamptz DEFAULT now(),
  read_by_admin  boolean NOT NULL DEFAULT false,
  read_by_user   boolean NOT NULL DEFAULT false,
  extra          jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS support_messages_chat_idx ON support_messages (chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS support_messages_user_idx ON support_messages (username, created_at DESC);

-- ---------------------------------------------------------------------------
-- Notifications
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notifications (
  id          text PRIMARY KEY,
  username    text,
  type        text NOT NULL DEFAULT 'system',
  title       text,
  body        text,
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at     timestamptz,
  created_at  timestamptz DEFAULT now(),
  extra       jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications (username, created_at DESC);
CREATE INDEX IF NOT EXISTS notifications_created_idx ON notifications (created_at DESC);
CREATE INDEX IF NOT EXISTS notifications_unread_idx ON notifications (username) WHERE read_at IS NULL;

-- ---------------------------------------------------------------------------
-- API keys
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS api_keys (
  id                text PRIMARY KEY,
  username          text NOT NULL,
  key_hash          text,
  key_prefix        text,
  masked            text,
  status            text NOT NULL DEFAULT 'pending',
  activation_state  text,
  created_at        timestamptz DEFAULT now(),
  expires_at        timestamptz,
  revoked_at        timestamptz,
  last_used_at      timestamptz,
  extra             jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE UNIQUE INDEX IF NOT EXISTS api_keys_hash_uq ON api_keys (key_hash) WHERE key_hash IS NOT NULL AND key_hash <> '';
CREATE INDEX IF NOT EXISTS api_keys_user_idx ON api_keys (username, created_at DESC);
CREATE INDEX IF NOT EXISTS api_keys_status_idx ON api_keys (status);

-- ---------------------------------------------------------------------------
-- Settings, audit, generic documents
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id          bigserial PRIMARY KEY,
  actor       text,
  actor_role  text,
  action      text NOT NULL,
  target      text,
  ip          text,
  user_agent  text,
  before      jsonb,
  after       jsonb,
  created_at  timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS audit_logs_actor_idx ON audit_logs (actor, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_logs_action_idx ON audit_logs (action, created_at DESC);

-- Long-tail application roots that do not have a dedicated table yet. Keeping a
-- generic document store means a new feature never silently loses data, while the
-- hot entities above still get real columns and indexes.
CREATE TABLE IF NOT EXISTS documents (
  path        text PRIMARY KEY,
  value       jsonb,
  updated_at  timestamptz DEFAULT now()
);

-- Hash of the last reconciled content of a collection root, so an unchanged
-- full-root write (the catalog is written as a whole) does not re-upsert rows.
CREATE TABLE IF NOT EXISTS root_state (
  path        text PRIMARY KEY,
  hash        text NOT NULL,
  row_count   integer NOT NULL DEFAULT 0,
  updated_at  timestamptz DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Durable write journal (replaces the Firebase outbox)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS write_journal (
  id          bigserial PRIMARY KEY,
  path        text NOT NULL,
  op          text NOT NULL,
  payload     jsonb,
  applied_at  timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS write_journal_applied_idx ON write_journal (applied_at DESC);

-- ---------------------------------------------------------------------------
-- Migration bookkeeping
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_migrations (
  version     text PRIMARY KEY,
  checksum    text,
  applied_at  timestamptz DEFAULT now()
);
