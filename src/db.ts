import { DatabaseSync } from 'node:sqlite'

export type RecordType = 'customer' | 'contact'
export type Source = 'portal' | 'salesforce' | 'reconciliation'

// The nine fields the brief names, and no others. Every write checks against
// this list before a column name is ever put into SQL.
export const FIELDS: Record<RecordType, string[]> = {
  customer: ['name', 'status', 'owner_email'],
  contact: ['full_name', 'phone', 'email', 'city', 'owner_email', 'customer_id'],
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS customers (
  id            INTEGER PRIMARY KEY,
  salesforce_id TEXT UNIQUE,
  name          TEXT,
  status        TEXT,
  owner_email   TEXT,
  created_at    TEXT,
  updated_at    TEXT
);

CREATE TABLE IF NOT EXISTS contacts (
  id            INTEGER PRIMARY KEY,
  salesforce_id TEXT UNIQUE,
  full_name     TEXT,
  phone         TEXT,
  email         TEXT,
  city          TEXT,
  owner_email   TEXT,
  customer_id   INTEGER REFERENCES customers(id),
  created_at    TEXT,
  updated_at    TEXT
);

CREATE TABLE IF NOT EXISTS field_state (
  record_type         TEXT    NOT NULL,
  record_id           INTEGER NOT NULL,
  field_name          TEXT    NOT NULL,
  changed_at          TEXT    NOT NULL,
  changed_by          TEXT,
  source              TEXT    NOT NULL,
  time_is_approximate INTEGER NOT NULL DEFAULT 0,
  last_sent_values    TEXT    NOT NULL DEFAULT '[]',
  PRIMARY KEY (record_type, record_id, field_name)
);

CREATE TABLE IF NOT EXISTS field_history (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  record_type        TEXT    NOT NULL,
  record_id          INTEGER NOT NULL,
  field_name         TEXT    NOT NULL,
  old_value          TEXT,
  new_value          TEXT,
  changed_by         TEXT,
  changed_at         TEXT    NOT NULL,
  source             TEXT    NOT NULL,
  outcome            TEXT    NOT NULL,
  caused_by_event_id TEXT,
  note               TEXT
);

CREATE INDEX IF NOT EXISTS ix_field_history_field
  ON field_history (record_type, record_id, field_name);

CREATE TABLE IF NOT EXISTS inbound_events (
  event_id        TEXT PRIMARY KEY,
  received_at     TEXT    NOT NULL,
  raw_body        TEXT    NOT NULL,
  status          TEXT    NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  processed_at    TEXT,
  note            TEXT
);

CREATE TABLE IF NOT EXISTS outbound_queue (
  record_type     TEXT    NOT NULL,
  record_id       INTEGER NOT NULL,
  fields_pending  TEXT    NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1,
  queued_at       TEXT    NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT    NOT NULL,
  status          TEXT    NOT NULL,
  last_error      TEXT,
  claimed_at      TEXT,
  PRIMARY KEY (record_type, record_id)
);
`

/**
 * Open the database, creating the six tables if they are missing.
 * Safe to call twice on the same file: that is what the restart tests rely on.
 */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(SCHEMA)
  return db
}

export function assertKnownField(recordType: RecordType, field: string): void {
  if (!FIELDS[recordType]?.includes(field)) {
    throw new Error(`unknown field ${recordType}.${field}`)
  }
}
