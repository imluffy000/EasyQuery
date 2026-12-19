-- Run once in an EMPTY, dedicated demo project. Provision login password separately.
BEGIN;
CREATE ROLE easyquery_reader LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER ROLE easyquery_reader SET default_transaction_read_only = on;
ALTER ROLE easyquery_reader SET statement_timeout = '2s';
CREATE SCHEMA easyquery_demo;
REVOKE ALL ON SCHEMA easyquery_demo FROM PUBLIC;
CREATE TABLE easyquery_demo.orders (
 id integer PRIMARY KEY, status text NOT NULL, total_amount numeric(12,2) NOT NULL
);
-- Same order IDs, statuses and gross amounts as 02-seed-demo.sql.
INSERT INTO easyquery_demo.orders
SELECT g, CASE WHEN g%19=0 THEN 'cancelled' WHEN g%23=0 THEN 'refunded'
 WHEN g%7=0 THEN 'pending' ELSE 'completed' END, (g*53)%15000+500
FROM generate_series(1,18000) g;
CREATE INDEX orders_status ON easyquery_demo.orders(status,id);
GRANT USAGE ON SCHEMA easyquery_demo TO easyquery_reader;
GRANT SELECT ON easyquery_demo.orders TO easyquery_reader;
ALTER TABLE easyquery_demo.orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY demo_read ON easyquery_demo.orders FOR SELECT TO easyquery_reader USING (true);
ANALYZE easyquery_demo.orders;
COMMIT;
