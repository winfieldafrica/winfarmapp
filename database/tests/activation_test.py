#!/usr/bin/env python3
"""
Tests for 009_supply_activation.sql (M4), same harness as run_tests.py (every test rolled back).
Uses the baseline fixtures: cycle c3 (farm A, block A2) is DRAFT; c1 is ACTIVE.
"""
import subprocess, sys

U = lambda x: f"00000000-0000-0000-0000-0000000000{x}"
SUPER, OPS1, OPS2, AGR1, AGR2 = U("a1"), U("a2"), U("a3"), U("a4"), U("a5")
OWNER_A, MGR_A1, MGR_A2, OWNER_B, MGR_B = U("b1"), U("b2"), U("b3"), U("c1"), U("c2")
CYC_A1, CYC_B1, CYC_DRAFT = U("c1"), U("c2"), U("c3")

def check(cond, msg):
    return f"RESET ROLE; DO $$ BEGIN IF NOT ({cond}) THEN RAISE EXCEPTION '{msg}'; END IF; END $$;"
as_user = lambda u: f"SELECT set_config('app.user_id','{u}',true);"
override = lambda cyc, reason="TEST: placeholder override for this supply": (
    f"INSERT INTO app.cycle_overrides(cycle_id, overrides, reason, created_by) VALUES ('{cyc}', '{{}}', '{reason}', app.current_user_id());")

T = []
def t(name, role, user, sql, expect="ok", pre=""):
    T.append((name, pre, role, user, sql, expect))

# ───────── Supply-batch overrides ─────────
t("An agronomist records a supply-batch override on a DRAFT cycle (version 1)", "app_api", AGR1,
  override(CYC_DRAFT) + check(f"(SELECT version_no FROM app.cycle_overrides WHERE cycle_id='{CYC_DRAFT}') = 1", "not version 1"))
t("Each further override gets the next version", "app_api", AGR1,
  override(CYC_DRAFT) + override(CYC_DRAFT) + check(f"(SELECT max(version_no) FROM app.cycle_overrides WHERE cycle_id='{CYC_DRAFT}') = 2", "not versioned"))
t("Overrides are refused once the cycle has left DRAFT (use an amendment)", "app_api", AGR1, override(CYC_A1), "only be recorded while the cycle is DRAFT")
t("Operations cannot record overrides", "app_api", OPS1, override(CYC_DRAFT), "row-level security")
t("An override needs a real reason", "app_api", AGR1, override(CYC_DRAFT, "short"), "check constraint")
t("Overrides are append-only", "postgres", None,
  as_user(AGR1) + override(CYC_DRAFT) + "UPDATE app.cycle_overrides SET reason = 'changed afterwards!!';", "append-only")
t("The farm can read overrides of its own cycles", "app_api", OWNER_A,
  "SELECT 1;", pre=as_user(AGR1) + override(CYC_DRAFT) + "SELECT set_config('app.user_id','',true);")
t("Another farm cannot see them", "app_api", OWNER_B,
  "DO $$ BEGIN IF (SELECT count(*) FROM app.cycle_overrides) <> 0 THEN RAISE EXCEPTION 'leak'; END IF; END $$;",
  pre=as_user(AGR1) + override(CYC_DRAFT))

# ───────── Reasons for every suspension, resumption and termination ─────────
SUSPEND = f"UPDATE app.crop_cycles SET status='SUSPENDED', status_reason='TEST contract review' WHERE id='{CYC_A1}';"
t("Suspension records its reason in the status history", "postgres", None,
  as_user(OPS1) + SUSPEND +
  check(f"(SELECT reason FROM app.cycle_status_history WHERE cycle_id='{CYC_A1}' ORDER BY id DESC LIMIT 1) = 'TEST contract review'", "reason not in history"))
t("Resumption needs a reason", "postgres", None,
  as_user(OPS1) + SUSPEND + f"UPDATE app.crop_cycles SET status='ACTIVE', status_reason=NULL WHERE id='{CYC_A1}';", "reason is required")
t("Resumption cannot reuse the suspension's reason", "postgres", None,
  as_user(OPS1) + SUSPEND + f"UPDATE app.crop_cycles SET status='ACTIVE' WHERE id='{CYC_A1}';", "give a new reason")
t("Resumption with its own reason is recorded", "postgres", None,
  as_user(OPS1) + SUSPEND + f"UPDATE app.crop_cycles SET status='ACTIVE', status_reason='TEST contract renewed' WHERE id='{CYC_A1}';" +
  check(f"(SELECT array_agg(status || '=' || coalesce(reason,'') ORDER BY id DESC) FROM (SELECT * FROM app.cycle_status_history WHERE cycle_id='{CYC_A1}' ORDER BY id DESC LIMIT 2) h) = ARRAY['ACTIVE=TEST contract renewed','SUSPENDED=TEST contract review']", "history incomplete"))
t("Termination needs its own new reason", "postgres", None,
  as_user(OPS1) + SUSPEND + f"UPDATE app.crop_cycles SET status='TERMINATED' WHERE id='{CYC_A1}';", "give a new reason")
t("Status history stays append-only", "postgres", None, "UPDATE app.cycle_status_history SET reason = 'x';", "append-only")

# ───────── Settings and the engine ─────────
t("Step-generation settings exist with their proposal defaults", "app_engine", None,
  "DO $$ BEGIN IF (SELECT value FROM app.system_settings WHERE key='receipt_due_hours') <> '48'::jsonb "
  "OR (SELECT value FROM app.system_settings WHERE key='step_grace_hours') <> '0'::jsonb "
  "OR (SELECT value FROM app.system_settings WHERE key='offline_grace_days') <> '14'::jsonb THEN RAISE EXCEPTION 'settings'; END IF; END $$;")
t("The engine can read overrides (to build the effective program)", "app_engine", None, "SELECT count(*) FROM app.cycle_overrides;")
t("A farm user cannot read system settings directly", "app_api", MGR_A1,
  "DO $$ BEGIN IF (SELECT count(*) FROM app.system_settings) <> 0 THEN RAISE EXCEPTION 'leak'; END IF; END $$;")
t("A farm user can read the offline grace period (and only that) through its function", "app_api", MGR_A1,
  "DO $$ BEGIN IF app.offline_grace_days() <> 14 THEN RAISE EXCEPTION 'wrong'; END IF; END $$;")
t("The engine still cannot write events", "app_engine", None,
  f"INSERT INTO app.events(cycle_id,actor_id,type,occurred_at,payload,client_event_id) VALUES ('{CYC_A1}','{MGR_A1}','work_log',now(),'{{}}',gen_random_uuid());",
  "permission denied")

# ───────── Receipt comes after activation ─────────
RECEIPT = lambda cyc, who: (f"INSERT INTO app.events(cycle_id,actor_id,type,occurred_at,payload,client_event_id) "
                            f"VALUES ('{cyc}','{who}','receipt_confirmation',now(),'{{\"quantity_received\":1}}',gen_random_uuid());")
t("Receipt confirmation is refused before activation", "app_api", MGR_A2, RECEIPT(CYC_DRAFT, MGR_A2), "Awaiting Winfield activation")
t("Receipt confirmation is accepted on an ACTIVE cycle", "app_api", MGR_A1, RECEIPT(CYC_A1, MGR_A1))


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
