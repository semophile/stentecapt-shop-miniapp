"""Shared SQL for the initial migration; later changes require new migrations."""
SCHEMA = """
CREATE TABLE products (
 id INTEGER PRIMARY KEY AUTOINCREMENT, source_key TEXT UNIQUE,
 title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'Другое',
 size TEXT NOT NULL DEFAULT '', measurements TEXT NOT NULL DEFAULT '',
 price INTEGER CHECK(price > 0 AND price <= 10000000), images TEXT NOT NULL DEFAULT '[]',
 status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','available','reserved','sold','hidden')),
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE INDEX products_catalog ON products(status, created_at DESC);
CREATE TABLE orders (
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, username TEXT NOT NULL DEFAULT '',
 request_key TEXT NOT NULL, product_id INTEGER NOT NULL REFERENCES products(id), product_title TEXT NOT NULL,
 product_size TEXT NOT NULL DEFAULT '', product_price INTEGER NOT NULL, delivery_fee INTEGER NOT NULL DEFAULT 400 CHECK(delivery_fee=400),
 total INTEGER NOT NULL CHECK(total=product_price+delivery_fee), payment TEXT NOT NULL,
 full_name TEXT NOT NULL, phone TEXT NOT NULL, city TEXT NOT NULL, ozon_address TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'awaiting_receipt' CHECK(status IN ('awaiting_receipt','pending_payment','paid','rejected','cancelled','expired')),
 receipt_path TEXT, receipt_mime TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
 UNIQUE(user_id, request_key)
);
CREATE INDEX orders_user ON orders(user_id, created_at DESC);
CREATE UNIQUE INDEX orders_active_product ON orders(product_id) WHERE status IN ('awaiting_receipt','pending_payment','paid');
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE outbox (
 id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, recipient INTEGER NOT NULL,
 payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
 delivered_at INTEGER, last_error TEXT
);
CREATE INDEX outbox_pending ON outbox(delivered_at,next_attempt);
CREATE TABLE admin_messages (order_id INTEGER NOT NULL REFERENCES orders(id), chat_id INTEGER NOT NULL,
 message_id INTEGER NOT NULL, PRIMARY KEY(order_id,chat_id,message_id));
CREATE TABLE bot_updates (id INTEGER PRIMARY KEY, payload TEXT NOT NULL, processed_at INTEGER);
CREATE TABLE import_groups (group_key TEXT PRIMARY KEY, admin_id INTEGER NOT NULL, caption TEXT NOT NULL DEFAULT '',
 file_ids TEXT NOT NULL DEFAULT '[]', created_at REAL NOT NULL, due_at REAL NOT NULL, product_id INTEGER REFERENCES products(id));
"""
