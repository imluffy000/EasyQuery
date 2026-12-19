-- Fresh Cloudflare install. The identity store never receives user database content.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  organization TEXT NOT NULL, created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logins (
  digest TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id),
  expires INTEGER NOT NULL, signer TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS logins_expiry ON logins(expires);
CREATE TABLE IF NOT EXISTS quotas (bucket TEXT PRIMARY KEY, n INTEGER NOT NULL);
