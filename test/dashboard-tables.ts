/** The tables an agent's object creates before the dashboard reads them. */
export const DASHBOARD_TABLES = `
CREATE TABLE mem_messages (i INTEGER PRIMARY KEY, kind TEXT, text TEXT, size INTEGER, date TEXT);
CREATE TABLE mem_nodes (l INTEGER, i INTEGER, text TEXT, size INTEGER, PRIMARY KEY (l, i));
CREATE TABLE mem_views (id INTEGER PRIMARY KEY, json TEXT);
CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE app_turns (chat_id TEXT, text TEXT);
CREATE TABLE app_approvals (id INTEGER PRIMARY KEY, summary TEXT, posted INTEGER);
CREATE TABLE app_usage (at INTEGER, kind TEXT, model TEXT, input INTEGER, output INTEGER, cache_read INTEGER, cost REAL);
CREATE TABLE app_skills (
  name TEXT PRIMARY KEY, description TEXT, body TEXT, created INTEGER, updated INTEGER,
  used_at INTEGER, use_count INTEGER, pinned INTEGER);
CREATE TABLE app_intents (
  id INTEGER PRIMARY KEY, description TEXT, triggers TEXT, created INTEGER, expires INTEGER,
  cooldown INTEGER, max_fires INTEGER, fire_count INTEGER, last_fired INTEGER, state TEXT);
CREATE TABLE app_policies (id INTEGER PRIMARY KEY, match TEXT, decision TEXT, created INTEGER);
CREATE TABLE app_audit (at INTEGER, who TEXT, action TEXT, target INTEGER, ok INTEGER)`;
