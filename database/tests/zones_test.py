#!/usr/bin/env python3
"""Tests for 010_zones_anchor_boundaries.sql (owner decisions on M4). Same harness as run_tests.py (rolled back)."""
import subprocess, sys

U = lambda x: f"00000000-0000-0000-0000-0000000000{x}"
SUPER, OPS1, AGR1 = U("a1"), U("a2"), U("a4")
OWNER_A, MGR_A1, OWNER_B = U("b1"), U("b2"), U("c1")
FARM_A, BLK_A1, CYC_A1 = U("f1"), U("e1"), U("c1")

def check(cond, msg):
    return f"RESET ROLE; DO $$ BEGIN IF NOT ({cond}) THEN RAISE EXCEPTION '{msg}'; END IF; END $$;"
as_user = lambda u: f"SELECT set_config('app.user_id','{u}',true);"
farm = lambda tz: f"INSERT INTO app.farms(name,country,timezone,created_by) VALUES ('TZ farm','KE',{tz},'{OPS1}');"

T = []
def t(name, role, user, sql, expect="ok", pre=""):
    T.append((name, pre, role, user, sql, expect))

# ───────── Farm time zone ─────────
t("A farm is created with an IANA time zone", "app_api", OPS1, farm("'Africa/Nairobi'"))
t("A farm without a time zone is refused", "app_api", OPS1,
  f"INSERT INTO app.farms(name,country,created_by) VALUES ('No TZ','KE','{OPS1}');", "IANA time zone")
t("An unknown time zone is refused", "app_api", OPS1, farm("'Mars/Olympus'"), "IANA time zone")
t("An abbreviation is not accepted as a zone", "app_api", OPS1, farm("'EAT'"), "IANA time zone")
t("Existing farms were given UTC once", "app_api", OWNER_A,
  f"DO $$ BEGIN IF (SELECT timezone FROM app.farms WHERE id='{FARM_A}') <> 'UTC' THEN RAISE EXCEPTION 'not UTC'; END IF; END $$;")

t("The engine can read farms (it computes due times in the farm's zone)", "app_engine", None,
  f"DO $$ BEGIN IF (SELECT timezone FROM app.farms WHERE id='{FARM_A}') IS NULL THEN RAISE EXCEPTION 'engine cannot read farms'; END IF; END $$;")
t("The engine cannot change farms", "app_engine", None,
  f"UPDATE app.farms SET timezone='Africa/Nairobi' WHERE id='{FARM_A}';", "permission denied")

# ───────── Clock anchor and planting date are fixed once set ─────────
t("The engine records the anchor once", "app_engine", None,
  f"UPDATE app.crop_cycles SET clock_anchor='planting_date' WHERE id='{CYC_A1}';" +
  f"UPDATE app.crop_cycles SET clock_anchor='supply_date' WHERE id='{CYC_A1}';", "clock anchor is fixed")
t("The confirmed planting date is fixed once recorded", "app_engine", None,
  f"UPDATE app.crop_cycles SET planting_date_confirmed='2026-01-02' WHERE id='{CYC_A1}';" +
  f"UPDATE app.crop_cycles SET planting_date_confirmed='2026-01-03' WHERE id='{CYC_A1}';", "planting date is fixed")
t("The API role cannot set the anchor", "app_api", OPS1,
  f"UPDATE app.crop_cycles SET clock_anchor='supply_date' WHERE id='{CYC_A1}';", "only the engine")
t("The API role cannot set the confirmed planting date either", "app_api", OPS1,
  f"UPDATE app.crop_cycles SET planting_date_confirmed='2026-01-02' WHERE id='{CYC_A1}';", "only the engine")

# ───────── Flags for steps that would be overdue at generation ─────────
FLAG = (f"INSERT INTO app.expected_step_flags(cycle_id,step_key,kind,title,earliest_at,due_at,latest_at,reason,generated_at) "
        f"VALUES ('{CYC_A1}','T1:feeding:F1','feeding','TEST',now()-interval '3 days',now()-interval '2 days',now()-interval '2 days','overdue at generation',now());")
t("The engine records a review flag", "app_engine", None, FLAG)
t("The API role cannot write review flags", "app_api", OPS1, FLAG, "permission denied")
t("The owning farm sees its review flags; another farm does not", "app_api", OWNER_B,
  "DO $$ BEGIN IF (SELECT count(*) FROM app.expected_step_flags) <> 0 THEN RAISE EXCEPTION 'leak'; END IF; END $$;", pre=FLAG)

# ───────── Block boundary shape ─────────
t("A non-polygon boundary is refused", "app_api", OPS1,
  f"UPDATE app.blocks SET geo_boundary='{{\"type\":\"Point\",\"coordinates\":[36,-1]}}' WHERE id='{BLK_A1}';", "block_boundary_is_polygon")
t("A polygon boundary is accepted", "app_api", OPS1,
  f"UPDATE app.blocks SET geo_boundary='{{\"type\":\"Polygon\",\"coordinates\":[[[36,-1],[36.001,-1],[36.001,-1.001],[36,-1]]]}}' WHERE id='{BLK_A1}';")

# ───────── Settings and their audit ─────────
t("Boundary requirement and clock anchor settings exist with the decided defaults", "app_engine", None,
  "DO $$ BEGIN IF (SELECT value FROM app.system_settings WHERE key='require_block_boundary') <> 'true'::jsonb "
  "OR (SELECT value FROM app.system_settings WHERE key='cycle_clock_anchor') <> '\"planting_date\"'::jsonb THEN RAISE EXCEPTION 'defaults'; END IF; END $$;")
t("Turning the boundary requirement off is audited with who, from and to", "app_api", SUPER,
  "UPDATE app.system_settings SET value='false'::jsonb WHERE key='require_block_boundary';" +
  check(f"EXISTS (SELECT 1 FROM app.audit_log WHERE action='setting.changed' AND actor_id='{SUPER}' AND actor_role='super_admin' "
        "AND meta->>'key'='require_block_boundary' AND meta->'from'='true'::jsonb AND meta->'to'='false'::jsonb)", "not audited"))
t("The reason given for a settings change is recorded in the audit", "app_api", SUPER,
  "SELECT set_config('app.setting_reason','TEST survey delayed',true);" +
  "UPDATE app.system_settings SET value='false'::jsonb WHERE key='require_block_boundary';" +
  check("(SELECT meta->>'reason' FROM app.audit_log WHERE action='setting.changed' ORDER BY id DESC LIMIT 1) = 'TEST survey delayed'", "no reason"))
t("Operations cannot change settings (and nothing is audited as changed)", "app_api", OPS1,
  "UPDATE app.system_settings SET value='false'::jsonb WHERE key='require_block_boundary';" +
  check("NOT EXISTS (SELECT 1 FROM app.audit_log WHERE action='setting.changed')", "audited a non-change"))


def run(name, pre, role, user, sql, expect):
    parts = ["BEGIN;"]
    if pre: parts.append(pre)
    if role != "postgres":
        parts.append(f"SET LOCAL ROLE {role};")
    if user:
        parts.append(f"SELECT set_config('app.user_id','{user}',true);")
    parts.append(sql)
    parts.append("ROLLBACK;")
    p = subprocess.run(["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"], input="\n".join(parts), capture_output=True, text=True)
    err = (p.stderr or "").strip()
    if expect == "ok":
        return p.returncode == 0, err.splitlines()[-1] if err else ""
    return (p.returncode != 0 and expect.lower() in err.lower()), (err.splitlines()[-1] if err else "(no error raised!)")


def main():
    fails = 0
    for i, (name, pre, role, user, sql, expect) in enumerate(T, 1):
        ok, msg = run(name, pre, role, user, sql, expect)
        print(f"{'PASS' if ok else 'FAIL'}  {i:02d}  {name}")
        if not ok:
            fails += 1
            print(f"        expected: {expect!r}\n        got:      {msg}")
    print(f"\n{len(T) - fails}/{len(T)} passed")
    sys.exit(1 if fails else 0)

main()
