#!/usr/bin/env python3
"""
Tests for 007_auth_support.sql (M2). Same harness as run_tests.py: each test runs in a transaction that is
always rolled back, as a given database role and app user, and expects "ok" or an error containing a phrase.
Runs against the fixture database left by run_all.sh with 007+ applied (`pnpm db:test` does this).
"""
import subprocess, sys

U = lambda x: f"00000000-0000-0000-0000-0000000000{x}"
SUPER, OPS1, AGR1 = U("a1"), U("a2"), U("a4")
OWNER_A, MGR_A1, MGR_B, SPARE = U("b1"), U("b2"), U("c2"), U("c9")
FARM_A, FARM_B = U("f1"), U("f2")
HASH = "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA"

def invite(token_hex, email, role="manager", farm=FARM_A, invited_by=OWNER_A, expired=False, used=False):
    when = "now() - interval '2 days', now() - interval '1 day'" if expired else "now(), now() + interval '7 days'"
    sql = (f"INSERT INTO app.farm_invites(farm_id,farm_role,email,token_hash,invited_by,created_at,expires_at) "
           f"VALUES ('{farm}','{role}','{email}',decode('{token_hex}','hex'),'{invited_by}',{when});")
    if used:
        sql += f"UPDATE app.farm_invites SET accepted_at = now() WHERE token_hash = decode('{token_hex}','hex');"
    return sql

def accept(token_hex, existing=None, name="New Person", pw=HASH):
    ex = f"'{existing}'" if existing else "NULL"
    return f"SELECT * FROM app.accept_farm_invite(decode('{token_hex}','hex'), {ex}, '{name}', '{pw}');"

def check(cond, msg):
    # Verification runs as the session superuser (RESET ROLE): the role under test may rightly be unable to read
    # the tables that prove the outcome. The action itself has already run as that role.
    return f"RESET ROLE; DO $$ BEGIN IF NOT ({cond}) THEN RAISE EXCEPTION '{msg}'; END IF; END $$;"

def staff_invite(token_hex, email, role="agronomist", expired=False):
    when = "now() - interval '2 days', now() - interval '1 day'" if expired else "now(), now() + interval '7 days'"
    return (f"INSERT INTO app.staff_invites(email,winfield_role,token_hash,invited_by,created_at,expires_at) "
            f"VALUES ('{email}','{role}',decode('{token_hex}','hex'),'{SUPER}',{when});")

T = []
def t(name, role, user, sql, expect="ok", pre=""):
    T.append((name, pre, role, user, sql, expect))

# ───────── Farm invitations ─────────
t("New person accepts a manager invitation: user, credentials, membership, invite marked used", "app_auth", None,
  accept("aa01") +
  check("EXISTS (SELECT 1 FROM app.users WHERE email='new@farm.test' AND kind='farm' AND is_active)", "user not created") +
  check("EXISTS (SELECT 1 FROM app.user_credentials c JOIN app.users u ON u.id=c.user_id WHERE u.email='new@farm.test')", "no credentials") +
  check(f"EXISTS (SELECT 1 FROM app.farm_memberships m JOIN app.users u ON u.id=m.user_id WHERE u.email='new@farm.test' AND m.farm_id='{FARM_A}' AND m.farm_role='manager' AND m.active)", "no membership") +
  check("(SELECT accepted_at IS NOT NULL FROM app.farm_invites WHERE token_hash=decode('aa01','hex'))", "invite not marked used") +
  check("EXISTS (SELECT 1 FROM app.audit_log WHERE action='invite.accept')", "accept not audited"),
  pre=invite("aa01", "new@farm.test"))
t("An invitation cannot be used twice", "app_auth", None, accept("aa02") + accept("aa02", name="Second Try"),
  "invitation already used", pre=invite("aa02", "twice@farm.test"))
t("A used invitation is refused", "app_auth", None, accept("aa03"), "invitation already used",
  pre=invite("aa03", "used@farm.test", used=True))
t("An expired invitation is refused", "app_auth", None, accept("aa04"), "invitation expired",
  pre=invite("aa04", "late@farm.test", expired=True))
t("An unknown token is refused", "app_auth", None, accept("ffff"), "invitation not found")
t("Existing account must be signed in to accept", "app_auth", None, accept("aa05"), "sign in as that account",
  pre=invite("aa05", "spare@farm.test"))
t("Existing account signed in as someone else is refused", "app_auth", None, accept("aa06", existing=MGR_B),
  "sign in as that account", pre=invite("aa06", "spare@farm.test"))
t("Existing account signed in as the invited person joins the farm", "app_auth", None,
  accept("aa07", existing=SPARE) +
  check(f"EXISTS (SELECT 1 FROM app.farm_memberships WHERE user_id='{SPARE}' AND farm_id='{FARM_A}' AND active)", "no membership"),
  pre=invite("aa07", "spare@farm.test"))
t("Signed-in user cannot take an invitation sent to an unregistered email", "app_auth", None, accept("aa08", existing=SPARE),
  "different email address", pre=invite("aa08", "someone-else@farm.test"))
t("A farm with an active owner cannot get a second owner", "app_auth", None, accept("aa09"),
  "already has an active owner", pre=invite("aa09", "owner2@farm.test", role="owner", invited_by=OPS1))
t("An active member cannot accept again", "app_auth", None, accept("aa0a", existing=MGR_A1), "already a member",
  pre=invite("aa0a", "mgrA1@farm.test"))
t("Winfield staff cannot join a farm", "app_auth", None, accept("aa0b", existing=OPS1), "cannot join a farm",
  pre=invite("aa0b", "ops1@wf.test", invited_by=OPS1))
t("Password must arrive as an argon2id hash", "app_auth", None, accept("aa0c", pw="plaintext"), "must be argon2id",
  pre=invite("aa0c", "pw@farm.test"))
t("Owner invited by Winfield becomes owner of an ownerless farm", "app_auth", None,
  accept("aa0d") + check(f"EXISTS (SELECT 1 FROM app.farm_memberships m JOIN app.users u ON u.id=m.user_id WHERE u.email='own@farm.test' AND m.farm_role='owner' AND m.active)", "not owner"),
  pre=f"UPDATE app.farm_memberships SET active=false WHERE farm_id='{FARM_B}' AND farm_role='owner';" + invite("aa0d", "own@farm.test", role="owner", farm=FARM_B, invited_by=OPS1))
t("Invitation to a suspended farm is refused", "app_auth", None, accept("aa0e"), "farm is not active",
  pre=invite("aa0e", "s@farm.test") + f"UPDATE app.farms SET status='SUSPENDED' WHERE id='{FARM_A}';")
t("The API role cannot call accept_farm_invite", "app_api", MGR_A1, accept("aa0f"), "permission denied",
  pre=invite("aa0f", "x@farm.test"))
t("The login service still cannot insert users directly", "app_auth", None,
  "INSERT INTO app.users(email,display_name,kind) VALUES ('direct@farm.test','D','farm');", "permission denied")

# ───────── Staff invitations ─────────
t("Super admin can create a staff invitation", "app_api", SUPER, staff_invite("bb01", "agro3@wf.test"))
t("Operations cannot create a staff invitation", "app_api", OPS1, staff_invite("bb02", "agro4@wf.test"), "row-level security")
# Visibility is asserted AS the role under test (no RESET ROLE), so this uses a plain DO block, not check().
t("Farm users cannot see staff invitations", "app_api", OWNER_A,
  "DO $$ BEGIN IF (SELECT count(*) FROM app.staff_invites) <> 0 THEN RAISE EXCEPTION 'visible'; END IF; END $$;",
  pre=staff_invite("bb03", "agro5@wf.test"))
t("Accepting a staff invitation creates a Winfield user with that role", "app_auth", None,
  f"SELECT * FROM app.accept_staff_invite(decode('bb04','hex'),'Agro Three','{HASH}');" +
  check("EXISTS (SELECT 1 FROM app.users WHERE email='agro3@wf.test' AND kind='winfield' AND winfield_role='agronomist')", "not created"),
  pre=staff_invite("bb04", "agro3@wf.test"))
t("A staff invitation cannot be used twice", "app_auth", None,
  f"SELECT * FROM app.accept_staff_invite(decode('bb05','hex'),'A','{HASH}');" * 2, "invitation already used",
  pre=staff_invite("bb05", "agro6@wf.test"))
t("An expired staff invitation is refused", "app_auth", None,
  f"SELECT * FROM app.accept_staff_invite(decode('bb06','hex'),'A','{HASH}');", "invitation expired",
  pre=staff_invite("bb06", "agro7@wf.test", expired=True))
t("A staff invitation for an existing email is refused", "app_auth", None,
  f"SELECT * FROM app.accept_staff_invite(decode('bb07','hex'),'A','{HASH}');", "already exists",
  pre=staff_invite("bb07", "ownerA@farm.test"))

# ───────── Bootstrap ─────────
t("Bootstrap is refused once a super admin exists", "app_auth", None,
  f"SELECT app.bootstrap_super_admin('first@wf.test','First','{HASH}');", "already exists")
t("Bootstrap works exactly once on a system with no super admin", "app_auth", None,
  f"SELECT app.bootstrap_super_admin('first@wf.test','First','{HASH}');" +
  check("EXISTS (SELECT 1 FROM app.users u JOIN app.user_credentials c ON c.user_id=u.id WHERE u.email='first@wf.test' AND u.winfield_role='super_admin')", "not created") +
  "SET LOCAL ROLE app_auth;" + f"SELECT app.bootstrap_super_admin('second@wf.test','Second','{HASH}');", "already exists",
  pre="UPDATE app.users SET winfield_role='analyst' WHERE winfield_role='super_admin';")
t("The API role cannot bootstrap", "app_api", OPS1, f"SELECT app.bootstrap_super_admin('x@wf.test','X','{HASH}');", "permission denied")

# ───────── Auth profile ─────────
t("Owners and Winfield staff require MFA; managers do not", "app_auth", None,
  f"CREATE TEMP TABLE p ON COMMIT DROP AS SELECT user_id, mfa_required FROM app.auth_profile('{OWNER_A}') "
  f"UNION ALL SELECT user_id, mfa_required FROM app.auth_profile('{OPS1}') "
  f"UNION ALL SELECT user_id, mfa_required FROM app.auth_profile('{MGR_A1}');" +
  check(f"(SELECT mfa_required FROM p WHERE user_id='{OWNER_A}')", "owner") +
  check(f"(SELECT mfa_required FROM p WHERE user_id='{OPS1}')", "ops") +
  check(f"NOT (SELECT mfa_required FROM p WHERE user_id='{MGR_A1}')", "manager"))
t("Losing ownership removes the owner MFA requirement immediately", "app_auth", None,
  f"CREATE TEMP TABLE p ON COMMIT DROP AS SELECT mfa_required FROM app.auth_profile('{OWNER_A}');" +
  check("NOT (SELECT mfa_required FROM p)", "still required"),
  pre=f"UPDATE app.farm_memberships SET active=false WHERE user_id='{OWNER_A}';")
t("The API role cannot read auth profiles", "app_api", MGR_A1, f"SELECT * FROM app.auth_profile('{OWNER_A}');", "permission denied")
t("Lockout and replay columns exist and the login service can update them", "app_auth", None,
  f"UPDATE app.user_credentials SET failed_window_start = now(), mfa_last_step = 1 WHERE user_id = '{MGR_A1}';")
t("Session method is recorded per refresh-token family and limited to known values", "app_auth", None,
  f"INSERT INTO app.refresh_tokens(user_id, token_hash, family_id, expires_at, amr) VALUES ('{MGR_A1}', decode('cc01','hex'), gen_random_uuid(), now() + interval '1 day', '{{pwd,sms}}');",
  "violates check constraint")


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
