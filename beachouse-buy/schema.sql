-- Tables for the D1 database "beachouse-buy". No names, emails, photos or card details are kept here.
CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, client TEXT NOT NULL, cents INTEGER NOT NULL, pay_id TEXT, paid_by TEXT UNIQUE, step TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS orders_step ON orders (step, at);
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL, until INTEGER NOT NULL);
