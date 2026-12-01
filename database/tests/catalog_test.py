#!/usr/bin/env python3
"""
Tests for 008_catalog_authoring.sql (M3). Same harness as run_tests.py: each test runs in a transaction that is
always rolled back, as a given database role and app user. Fixture names starting TEST- are demo-only.
"""
import subprocess, sys

U = lambda x: f"00000000-0000-0000-0000-0000000000{x}"
SUPER, OPS1, AGR1, AGR2, ANALYST = U("a1"), U("a2"), U("a4"), U("a5"), U("a6")
CROP, PROGRAM, PV_APPROVED, PV_DRAFT = U("d1"), U("d2"), U("d3"), U("d4")

def check(cond, msg):
    return f"RESET ROLE; DO $$ BEGIN IF NOT ({cond}) THEN RAISE EXCEPTION '{msg}'; END IF; END $$;"
def threat(key, status="UNVALIDATED"):
    return f"INSERT INTO app.threats(key,name,kind,content,status) VALUES ('{key}','TEST threat','pest','{{}}','{status}');"
def product(name):
    return f"INSERT INTO app.products(name,kind,content) VALUES ('{name}','other','{{}}');"
as_user = lambda u: f"SELECT set_config('app.user_id','{u}',true);"

VARIETY = "00000000-0000-0000-0000-0000000000e9"
PROG_V = "00000000-0000-0000-0000-0000000000ea"
SETUP_VARIETY = (f"INSERT INTO app.varieties(id,crop_id,name) VALUES ('{VARIETY}','{CROP}','TEST variety');")
SETUP_OVERRIDE_PROG = SETUP_VARIETY + (f"INSERT INTO app.crop_programs(id,crop_id,variety_id,name,base_program_id) "
                                       f"VALUES ('{PROG_V}','{CROP}','{VARIETY}','TEST variety layer','{PROGRAM}');")

T = []
def t(name, role, user, sql, expect="ok", pre=""):
    T.append((name, pre, role, user, sql, expect))

# ───────── Demo crops ─────────
t("A crop named TEST- must be a demo crop", "app_api", AGR1,
  "INSERT INTO app.crops(name,cycle_type,is_demo) VALUES ('TEST-Real','SHORT_CYCLE',false);", "test_named_crops_are_demo")
t("An agronomist can add a TEST- demo crop", "app_api", AGR1,
  "INSERT INTO app.crops(name,cycle_type,is_demo) VALUES ('TEST-Demo','SHORT_CYCLE',true);")
t("A demo crop can never become a real crop", "app_api", AGR1,
  f"UPDATE app.crops SET is_demo = false WHERE name = 'TEST-Demo2';", "can never become a real crop",
  pre="INSERT INTO app.crops(name,cycle_type,is_demo) VALUES ('TEST-Demo2','SHORT_CYCLE',true);")
t("Marking a real crop as demo (the safe direction) is allowed", "app_api", AGR1,
  f"UPDATE app.crops SET is_demo = true WHERE id = '{CROP}';")
t("cycle_type is fixed when a crop is created", "app_api", AGR1,
  f"UPDATE app.crops SET cycle_type = 'PERENNIAL' WHERE id = '{CROP}';", "cycle_type is fixed")

# ───────── Threat library and products: maker-checker ─────────
t("A new threat starts UNVALIDATED and records its author", "app_api", AGR1,
  threat("TEST-t1") + check(f"(SELECT created_by FROM app.threats WHERE key='TEST-t1') = '{AGR1}'", "author not recorded"))
t("A threat cannot be created already APPROVED", "app_api", AGR1, threat("TEST-t2", "APPROVED"), "must start as UNVALIDATED")
t("The author cannot approve their own threat", "app_api", AGR1,
  threat("TEST-t3") + "UPDATE app.threats SET status='APPROVED' WHERE key='TEST-t3';", "maker-checker")
t("A second agronomist approves a threat", "postgres", None,
  as_user(AGR1) + threat("TEST-t4") + as_user(AGR2) + "UPDATE app.threats SET status='APPROVED' WHERE key='TEST-t4';" +
  check(f"(SELECT approved_by = '{AGR2}' AND approved_at IS NOT NULL FROM app.threats WHERE key='TEST-t4')", "approval not recorded"))
t("Operations cannot approve a threat (no write rights)", "app_api", OPS1,
  "DO $$ DECLARE c int; BEGIN UPDATE app.threats SET status='APPROVED' WHERE key='TEST-t5'; GET DIAGNOSTICS c = ROW_COUNT; IF c <> 0 THEN RAISE EXCEPTION 'updated'; END IF; END $$;",
  pre=f"SELECT set_config('app.user_id','{AGR1}',true);" + threat("TEST-t5"))
t("A super admin cannot approve a threat (agronomists only)", "postgres", None,
  as_user(AGR1) + threat("TEST-t6") + as_user(SUPER) + "UPDATE app.threats SET status='APPROVED' WHERE key='TEST-t6';",
  "only an active Winfield agronomist")
t("An approved threat is immutable", "postgres", None,
  as_user(AGR1) + threat("TEST-t7") + as_user(AGR2) + "UPDATE app.threats SET status='APPROVED' WHERE key='TEST-t7';" +
  "UPDATE app.threats SET content='{\"x\":1}' WHERE key='TEST-t7';", "immutable")
t("A threat key can never change", "app_api", AGR1,
  threat("TEST-t8") + "UPDATE app.threats SET key='TEST-t8b' WHERE key='TEST-t8';", "key can never change")
t("Approved -> retired is allowed; retired cannot come back", "postgres", None,
  as_user(AGR1) + threat("TEST-t9") + as_user(AGR2) + "UPDATE app.threats SET status='APPROVED' WHERE key='TEST-t9';" +
  "UPDATE app.threats SET status='RETIRED' WHERE key='TEST-t9';" + "UPDATE app.threats SET status='APPROVED' WHERE key='TEST-t9';",
  "illegal status change")
t("Products follow the same maker-checker rule", "app_api", AGR1,
  product("TEST product") + "UPDATE app.products SET status='APPROVED' WHERE name='TEST product';", "maker-checker")
t("An analyst cannot add to the threat library", "app_api", ANALYST, threat("TEST-t10"), "row-level security")

# ───────── Override layers ─────────
t("A variety program layered on the crop default is accepted", "app_api", AGR1, SETUP_OVERRIDE_PROG)
t("A variety or region program must name its base", "app_api", AGR1,
  SETUP_VARIETY + f"INSERT INTO app.crop_programs(crop_id,variety_id,name) VALUES ('{CROP}','{VARIETY}','x');", "must name its base")
t("A crop default program has no base", "app_api", AGR1,
  f"INSERT INTO app.crops(id,name,cycle_type) VALUES ('{U('c7')}','Okra','SHORT_CYCLE');"
  f"INSERT INTO app.crop_programs(crop_id,region,name,base_program_id) VALUES ('{U('c7')}',NULL,'x','{PROGRAM}');", "has no base program")
t("Only one program per crop/variety/region", "app_api", AGR1,
  f"INSERT INTO app.crop_programs(crop_id,name) VALUES ('{CROP}','duplicate default');", "one_program_per_scope")
t("The base must be the same crop", "app_api", AGR1,
  f"INSERT INTO app.crops(id,name,cycle_type) VALUES ('{U('c8')}','Okra2','SHORT_CYCLE');"
  f"INSERT INTO app.crop_programs(crop_id,region,name,base_program_id) VALUES ('{U('c8')}','KE-01','x','{PROGRAM}');", "same crop")
t("The base must be strictly less specific", "app_api", AGR1,
  SETUP_OVERRIDE_PROG + f"INSERT INTO app.crop_programs(crop_id,region,name,base_program_id) VALUES ('{CROP}','KE-01','x','{PROG_V}');",
  "strictly less specific")
t("A program's scope and base are fixed", "app_api", AGR1,
  SETUP_OVERRIDE_PROG + f"UPDATE app.crop_programs SET region='KE-02' WHERE id='{PROG_V}';", "fixed when it is created")
t("A version of an override program must name an APPROVED base version", "app_api", AGR1,
  SETUP_OVERRIDE_PROG + f"INSERT INTO app.program_versions(program_id,version_no,content,authored_by) VALUES ('{PROG_V}',1,'{{}}','{AGR1}');",
  "must layer on a base version")
t("The base version must belong to the base program and be APPROVED", "app_api", AGR1,
  SETUP_OVERRIDE_PROG + f"INSERT INTO app.program_versions(program_id,version_no,content,authored_by,base_version_id,overrides) VALUES ('{PROG_V}',1,'{{}}','{AGR1}','{PV_DRAFT}','{{}}');",
  "must be APPROVED")
t("An override version on an APPROVED base is accepted", "app_api", AGR1,
  SETUP_OVERRIDE_PROG + f"INSERT INTO app.program_versions(program_id,version_no,content,authored_by,base_version_id,overrides) VALUES ('{PROG_V}',1,'{{}}','{AGR1}','{PV_APPROVED}','{{}}');")
t("overrides and base_version go together", "app_api", AGR1,
  SETUP_OVERRIDE_PROG + f"INSERT INTO app.program_versions(program_id,version_no,content,authored_by,base_version_id) VALUES ('{PROG_V}',1,'{{}}','{AGR1}','{PV_APPROVED}');",
  "overrides_need_base")

# ───────── Maker-checker hardening on program versions ─────────
t("Only the author can edit a draft", "app_api", AGR2,
  f"UPDATE app.program_versions SET content='{{\"x\":1}}' WHERE id='{PV_DRAFT}';", "only the author can edit a draft")
t("The author can edit their draft", "app_api", AGR1, f"UPDATE app.program_versions SET content='{{\"x\":1}}' WHERE id='{PV_DRAFT}';")
t("Only the author can submit for review", "app_api", AGR2,
  f"UPDATE app.program_versions SET status='IN_REVIEW' WHERE id='{PV_DRAFT}';", "only the author can submit")
t("Content is frozen while in review (the reviewer cannot change what they approve)", "postgres", None,
  as_user(AGR1) + f"UPDATE app.program_versions SET status='IN_REVIEW' WHERE id='{PV_DRAFT}';" +
  as_user(AGR2) + f"UPDATE app.program_versions SET content='{{\"y\":1}}' WHERE id='{PV_DRAFT}';", "frozen while IN_REVIEW")
t("A reviewer can send a version back to draft", "postgres", None,
  as_user(AGR1) + f"UPDATE app.program_versions SET status='IN_REVIEW' WHERE id='{PV_DRAFT}';" +
  as_user(AGR2) + f"UPDATE app.program_versions SET status='DRAFT' WHERE id='{PV_DRAFT}';")
t("Submit by the author, approval by a second agronomist still works end to end", "postgres", None,
  as_user(AGR1) + f"UPDATE app.program_versions SET status='IN_REVIEW' WHERE id='{PV_DRAFT}';" +
  as_user(AGR2) + f"UPDATE app.program_versions SET status='APPROVED', reviewed_by='{AGR2}' WHERE id='{PV_DRAFT}';" +
  check(f"(SELECT status = 'APPROVED' AND published_at IS NOT NULL FROM app.program_versions WHERE id='{PV_DRAFT}')", "not approved"))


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
