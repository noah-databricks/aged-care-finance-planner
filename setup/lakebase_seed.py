#!/usr/bin/env python3
"""Lakebase schema `planner` for the finance planner: tables, seed rows and the app's grants.

Called by setup.py. Seeds:
  scenario      BASE (Approved), UPSIDE (Draft), DOWNSIDE (Draft), REFORECAST (Draft, the working version)
  driver_input  UPSIDE / DOWNSIDE overrides copied from Delta scenario_driver_input, plus UPSIDE hired_fte rows
                (FTE level per home x month, rounded up to 0.5) so Upside can deliver its planned care minutes
"""

import sys
import time

import psycopg
from databricks.sdk import WorkspaceClient

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from guardrail_check import HIRES_SQL, calc_cte  # noqa: E402

DB = "databricks_postgres"
SCHEMA = "planner"

DDL = f"""
CREATE SCHEMA IF NOT EXISTS {SCHEMA};

CREATE TABLE IF NOT EXISTS {SCHEMA}.scenario (
  scenario_id TEXT PRIMARY KEY,
  scenario_name TEXT NOT NULL,
  base_scenario_id TEXT,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Submitted', 'Approved')),
  created_by TEXT, created_at TIMESTAMPTZ DEFAULT now(),
  updated_by TEXT, updated_at TIMESTAMPTZ DEFAULT now(),
  submitted_by TEXT, submitted_at TIMESTAMPTZ,
  approved_by TEXT, approved_at TIMESTAMPTZ);

CREATE TABLE IF NOT EXISTS {SCHEMA}.driver_input (
  scenario_id TEXT NOT NULL,
  residence_id TEXT NOT NULL,
  month DATE,
  driver_id TEXT NOT NULL,
  value DOUBLE PRECISION,
  updated_by TEXT, updated_at TIMESTAMPTZ DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS driver_input_key
  ON {SCHEMA}.driver_input (scenario_id, residence_id, (COALESCE(month, DATE '1900-01-01')), driver_id);

CREATE TABLE IF NOT EXISTS {SCHEMA}.line_input (
  scenario_id TEXT NOT NULL,
  residence_id TEXT NOT NULL,
  month DATE NOT NULL,
  account_id TEXT NOT NULL,
  amount DOUBLE PRECISION,
  note TEXT,
  updated_by TEXT, updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (scenario_id, residence_id, month, account_id));

CREATE TABLE IF NOT EXISTS {SCHEMA}.input_audit (
  event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scenario_id TEXT,
  table_name TEXT,
  key_json JSONB,
  old_value TEXT,
  new_value TEXT,
  changed_by TEXT,
  changed_at TIMESTAMPTZ DEFAULT now());

CREATE TABLE IF NOT EXISTS {SCHEMA}.pack_commentary (
  period TEXT NOT NULL,
  scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('MONTH', 'YTD')),
  body JSONB,
  source TEXT CHECK (source IN ('ai', 'edited')),
  updated_by TEXT, updated_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (period, scope, mode));

CREATE TABLE IF NOT EXISTS {SCHEMA}.decision_card (
  card_id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ DEFAULT now(),
  kind TEXT,
  severity TEXT CHECK (severity IN ('decision', 'fyi')),
  residence_id TEXT,
  title TEXT,
  signal TEXT,
  evidence JSONB,
  impact JSONB,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'dismissed', 'done')),
  chosen_option TEXT,
  approved_by TEXT, approved_at TIMESTAMPTZ);

CREATE TABLE IF NOT EXISTS {SCHEMA}.card_option (
  card_id TEXT NOT NULL REFERENCES {SCHEMA}.decision_card (card_id) ON DELETE CASCADE,
  option_id TEXT NOT NULL,
  label TEXT,
  summary TEXT,
  drivers JSONB,
  impact JSONB,
  guardrails JSONB,
  PRIMARY KEY (card_id, option_id));

CREATE TABLE IF NOT EXISTS {SCHEMA}.draft_action (
  action_id TEXT PRIMARY KEY,
  card_id TEXT REFERENCES {SCHEMA}.decision_card (card_id) ON DELETE CASCADE,
  kind TEXT CHECK (kind IN ('roster', 'email', 'target')),
  title TEXT,
  body TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent')),
  created_at TIMESTAMPTZ DEFAULT now());

CREATE TABLE IF NOT EXISTS {SCHEMA}.card_outcome (
  card_id TEXT REFERENCES {SCHEMA}.decision_card (card_id) ON DELETE CASCADE,
  measured_at TIMESTAMPTZ DEFAULT now(),
  summary TEXT,
  delivered_pct DOUBLE PRECISION);

CREATE TABLE IF NOT EXISTS {SCHEMA}.workbook (
  workbook_id TEXT PRIMARY KEY, scenario_id TEXT NOT NULL, snapshot JSONB NOT NULL, names JSONB NOT NULL,
  updated_by TEXT, updated_at TIMESTAMPTZ DEFAULT now());

CREATE TABLE IF NOT EXISTS {SCHEMA}.cell_comment (
  comment_id TEXT PRIMARY KEY, scenario_id TEXT NOT NULL, sheet TEXT NOT NULL, cell TEXT NOT NULL, row_key TEXT,
  author TEXT NOT NULL, author_role TEXT NOT NULL, body TEXT NOT NULL, resolved BOOLEAN DEFAULT false, created_at TIMESTAMPTZ DEFAULT now());

CREATE TABLE IF NOT EXISTS {SCHEMA}.agent_thread (
  thread_id TEXT PRIMARY KEY, scenario_id TEXT NOT NULL, title TEXT NOT NULL, messages JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by TEXT, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
"""

SCENARIOS = [
    ("BASE", "Base", None,
     "Current trajectory: Coral Pines agency glide path to ~6% by Jun 2027, July wage rise 3.5%.", "Approved"),
    ("UPSIDE", "Upside", "BASE",
     "Occupancy +2 pts every home, agency share 40% lower than Base, extra employed care staff to hold care minutes.",
     "Draft"),
    ("DOWNSIDE", "Downside", "BASE",
     "Occupancy -3 pts every home, care wages +4%, agency share 50% higher than Base.", "Draft"),
    ("REFORECAST", "November reforecast", "BASE",
     "Working reforecast after the October close. Starts from Base.", "Draft"),
]
TABLES = ["scenario", "driver_input", "line_input", "input_audit", "pack_commentary", "decision_card",
          "card_option", "draft_action", "card_outcome", "workbook", "cell_comment", "agent_thread"]


def connect(w: WorkspaceClient, project: str):
    """Connect to the project's default branch as the identity running setup (the project owner)."""
    branches = list(w.postgres.list_branches(parent=project))
    branch = next((b for b in branches if b.status and getattr(b.status, "default", False)), branches[0]).name
    endpoint = next(iter(w.postgres.list_endpoints(parent=branch))).name
    host = w.postgres.get_endpoint(name=endpoint).status.hosts.host
    cred = w.postgres.generate_database_credential(endpoint=endpoint)
    me = w.current_user.me().user_name
    return psycopg.connect(host=host, dbname=DB, user=me, password=cred.token, sslmode="require",
                           autocommit=False, connect_timeout=30), endpoint


def delta_rows(w: WorkspaceClient, wh: str, sql: str):
    r = w.statement_execution.execute_statement(statement=sql, warehouse_id=wh, wait_timeout="50s")
    while r.status.state.value in ("PENDING", "RUNNING"):
        time.sleep(1)
        r = w.statement_execution.get_statement(r.statement_id)
    if r.status.state.value != "SUCCEEDED":
        raise RuntimeError(r.status.error.message)
    rows = list(r.result.data_array or []) if r.result else []
    nxt = r.result.next_chunk_index if r.result else None
    while nxt is not None:
        ch = w.statement_execution.get_statement_result_chunk_n(r.statement_id, nxt)
        rows += ch.data_array or []
        nxt = ch.next_chunk_index
    return rows


def seed(cx, w: WorkspaceClient, wh: str, fq: str):
    """Drop and recreate schema planner, then seed it (all app edits, commentary and inbox state are reset)."""
    with cx.cursor() as cur:
        cur.execute(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE")
        cur.execute(DDL)
        for sid, name, base, desc, status in SCENARIOS:
            cur.execute(f"""
INSERT INTO {SCHEMA}.scenario (scenario_id, scenario_name, base_scenario_id, description, status,
  created_by, created_at, updated_by, updated_at, approved_by, approved_at)
VALUES (%s, %s, %s, %s, %s, 'seed', now(), 'seed', now(),
  CASE WHEN %s = 'Approved' THEN 'seed' END, CASE WHEN %s = 'Approved' THEN now() END)""",
                        (sid, name, base, desc, status, status, status))
        ovr = delta_rows(w, wh, f"""
SELECT scenario_id, residence_id, CAST(month AS STRING), driver_id, value FROM {fq}.scenario_driver_input
WHERE scenario_id IN ('UPSIDE', 'DOWNSIDE') AND updated_by = 'seed'""")
        hires = delta_rows(w, wh, f"WITH {calc_cte(fq)}\n" + HIRES_SQL.format(calc="c0").replace(
            "SELECT 'UPSIDE' AS scenario_id, c.residence_id, c.month,",
            "SELECT 'UPSIDE' AS scenario_id, c.residence_id, CAST(c.month AS STRING),"))
        rows = [(s, r, m, d, float(v)) for s, r, m, d, v in ovr + hires]
        cur.executemany(f"""
INSERT INTO {SCHEMA}.driver_input (scenario_id, residence_id, month, driver_id, value, updated_by, updated_at)
VALUES (%s, %s, %s, %s, %s, 'seed', now())""", rows)
    cx.commit()
    print(f"  planner seeded: {len(SCENARIOS)} scenarios, {len(ovr)} overrides, {len(hires)} UPSIDE hired_fte rows", flush=True)


def grant(cx, sp: str) -> bool:
    """Grant the app's service principal DML on planner. False if its Postgres role doesn't exist yet."""
    with cx.cursor() as cur:
        cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (sp,))
        if not cur.fetchone():
            return False
        q = psycopg.sql.Identifier(sp).as_string(cx)
        cur.execute(f"GRANT USAGE ON SCHEMA {SCHEMA} TO {q}")
        cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA {SCHEMA} TO {q}")
        cur.execute(f"ALTER DEFAULT PRIVILEGES IN SCHEMA {SCHEMA} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {q}")
    cx.commit()
    return True
