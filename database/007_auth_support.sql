-- 007_auth_support.sql — forward-only additions for M2 (authentication and accounts).
-- Never edits 001–006. Adds the minimum the login service (app_auth) needs, as narrow SECURITY DEFINER
-- functions rather than wider grants: app_auth still cannot insert users or memberships directly.

SET search_path = app, public;

-- ───────── Lockout window and TOTP replay protection ─────────
-- failed_window_start: start of the current 15-minute failure window (addendum §G.1: 5 failures in 15 minutes).
-- mfa_last_step: last accepted TOTP time step; a code for the same or an earlier step is refused (no replay).
ALTER TABLE app.user_credentials
  ADD COLUMN failed_window_start timestamptz,
  ADD COLUMN mfa_last_step bigint;

-- How each session family was authenticated (e.g. {pwd} or {pwd,otp}), carried across refresh-token rotation
-- so a refreshed access token never claims more than the original sign-in proved.
ALTER TABLE app.refresh_tokens
  ADD COLUMN amr text[] NOT NULL DEFAULT '{pwd}' CHECK (amr <@ ARRAY['pwd','otp']::text[] AND 'pwd' = ANY(amr));

-- ───────── Winfield staff invitations (farm_invites only covers farm roles) ─────────
CREATE TABLE app.staff_invites (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email            citext NOT NULL,
  winfield_role    text NOT NULL CHECK (winfield_role IN ('super_admin','agronomist','operations','analyst','field_officer')),
  token_hash       bytea NOT NULL UNIQUE,
  invited_by       uuid NOT NULL REFERENCES app.users(id),
  expires_at       timestamptz NOT NULL,
  accepted_at      timestamptz,
  accepted_user_id uuid REFERENCES app.users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
ALTER TABLE app.staff_invites ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.staff_invites FROM PUBLIC;
GRANT SELECT, INSERT ON app.staff_invites TO app_api;
CREATE POLICY staff_invites_select ON app.staff_invites FOR SELECT TO app_api USING (app.has_winfield_role('{super_admin}'));
CREATE POLICY staff_invites_insert ON app.staff_invites FOR INSERT TO app_api
  WITH CHECK (invited_by = app.current_user_id() AND app.has_winfield_role('{super_admin}'));

-- ───────── What the login service may know about a user ─────────
-- MFA is required for every Winfield role and for anyone who is an active farm owner (spec §15, addendum §G.1).
CREATE FUNCTION app.auth_profile(p_user uuid)
RETURNS TABLE (user_id uuid, is_active boolean, kind text, winfield_role text, is_owner boolean, mfa_required boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT u.id, u.is_active, u.kind, u.winfield_role, o.is_owner, (u.winfield_role IS NOT NULL OR o.is_owner)
  FROM app.users u
  CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM app.farm_memberships m
                       WHERE m.user_id = u.id AND m.active AND m.farm_role = 'owner') AS is_owner) o
  WHERE u.id = p_user
$$;

-- ───────── Accepting a farm invitation ─────────
-- New person: p_existing_user is NULL; a farm user and credentials are created from the invitation.
-- Existing person: the API passes the signed-in user's id, which must match the invited email.
-- The invitation is locked, checked (exists, unused, unexpired) and marked used in the same transaction.
CREATE FUNCTION app.accept_farm_invite(p_token_hash bytea, p_existing_user uuid, p_display_name text,
                                       p_password_hash text, p_locale text DEFAULT 'en')
RETURNS TABLE (user_id uuid, farm_id uuid, farm_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE inv app.farm_invites; u app.users; m app.farm_memberships; uid uuid;
BEGIN
  SELECT * INTO inv FROM app.farm_invites WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'invitation not found' USING ERRCODE = 'no_data_found'; END IF;
  IF inv.accepted_at IS NOT NULL THEN RAISE EXCEPTION 'invitation already used' USING ERRCODE = 'check_violation'; END IF;
  IF inv.expires_at <= now() THEN RAISE EXCEPTION 'invitation expired' USING ERRCODE = 'check_violation'; END IF;
  IF (SELECT status FROM app.farms WHERE id = inv.farm_id) <> 'ACTIVE' THEN
    RAISE EXCEPTION 'farm is not active' USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO u FROM app.users WHERE email = inv.email;
  IF FOUND THEN
    IF p_existing_user IS DISTINCT FROM u.id THEN
      RAISE EXCEPTION 'an account with this email already exists: sign in as that account to accept' USING ERRCODE = 'check_violation';
    END IF;
    IF u.kind <> 'farm' THEN RAISE EXCEPTION 'Winfield staff accounts cannot join a farm' USING ERRCODE = 'check_violation'; END IF;
    IF NOT u.is_active THEN RAISE EXCEPTION 'account is deactivated' USING ERRCODE = 'check_violation'; END IF;
    uid := u.id;
  ELSE
    IF p_existing_user IS NOT NULL THEN
      RAISE EXCEPTION 'this invitation was sent to a different email address' USING ERRCODE = 'check_violation';
    END IF;
    IF COALESCE(length(trim(p_display_name)), 0) = 0 THEN RAISE EXCEPTION 'display name is required' USING ERRCODE = 'check_violation'; END IF;
    IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
      RAISE EXCEPTION 'password hash must be argon2id' USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO app.users(email, display_name, kind, locale) VALUES (inv.email, trim(p_display_name), 'farm', COALESCE(p_locale, 'en'))
      RETURNING id INTO uid;
    INSERT INTO app.user_credentials(user_id, password_hash) VALUES (uid, p_password_hash);
  END IF;

  IF inv.farm_role = 'owner' AND EXISTS (SELECT 1 FROM app.farm_memberships x
                                         WHERE x.farm_id = inv.farm_id AND x.farm_role = 'owner' AND x.active AND x.user_id <> uid) THEN
    RAISE EXCEPTION 'this farm already has an active owner' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO m FROM app.farm_memberships x WHERE x.farm_id = inv.farm_id AND x.user_id = uid;
  IF FOUND AND m.active THEN RAISE EXCEPTION 'already a member of this farm' USING ERRCODE = 'check_violation'; END IF;
  IF FOUND THEN
    UPDATE app.farm_memberships SET active = true, farm_role = inv.farm_role WHERE id = m.id;
  ELSE
    INSERT INTO app.farm_memberships(farm_id, user_id, farm_role) VALUES (inv.farm_id, uid, inv.farm_role);
  END IF;

  UPDATE app.farm_invites SET accepted_at = now(), accepted_user_id = uid WHERE id = inv.id;
  INSERT INTO app.audit_log(actor_id, actor_role, action, resource, farm_id, result, meta)
    VALUES (uid, inv.farm_role, 'invite.accept', 'farm_invite:' || inv.id, inv.farm_id, 'allowed',
            jsonb_build_object('new_account', p_existing_user IS NULL));
  RETURN QUERY SELECT uid, inv.farm_id, inv.farm_role;
END $$;

-- ───────── Accepting a Winfield staff invitation (always a new account) ─────────
CREATE FUNCTION app.accept_staff_invite(p_token_hash bytea, p_display_name text, p_password_hash text, p_locale text DEFAULT 'en')
RETURNS TABLE (user_id uuid, winfield_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE inv app.staff_invites; uid uuid;
BEGIN
  SELECT * INTO inv FROM app.staff_invites WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'invitation not found' USING ERRCODE = 'no_data_found'; END IF;
  IF inv.accepted_at IS NOT NULL THEN RAISE EXCEPTION 'invitation already used' USING ERRCODE = 'check_violation'; END IF;
  IF inv.expires_at <= now() THEN RAISE EXCEPTION 'invitation expired' USING ERRCODE = 'check_violation'; END IF;
  IF EXISTS (SELECT 1 FROM app.users WHERE email = inv.email) THEN
    RAISE EXCEPTION 'an account with this email already exists' USING ERRCODE = 'check_violation';
  END IF;
  IF COALESCE(length(trim(p_display_name)), 0) = 0 THEN RAISE EXCEPTION 'display name is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
    RAISE EXCEPTION 'password hash must be argon2id' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO app.users(email, display_name, kind, winfield_role, locale)
    VALUES (inv.email, trim(p_display_name), 'winfield', inv.winfield_role, COALESCE(p_locale, 'en')) RETURNING id INTO uid;
  INSERT INTO app.user_credentials(user_id, password_hash) VALUES (uid, p_password_hash);
  UPDATE app.staff_invites SET accepted_at = now(), accepted_user_id = uid WHERE id = inv.id;
  INSERT INTO app.audit_log(actor_id, actor_role, action, resource, result, meta)
    VALUES (uid, inv.winfield_role, 'staff_invite.accept', 'staff_invite:' || inv.id, 'allowed', NULL);
  RETURN QUERY SELECT uid, inv.winfield_role;
END $$;

-- ───────── First super admin (`pnpm bootstrap:admin`) ─────────
-- Works exactly once: refused if any super admin row has ever existed (active or not). Later super admins are
-- invited through staff_invites. Runs as app_auth, so the bootstrap command never needs the owner login.
CREATE FUNCTION app.bootstrap_super_admin(p_email citext, p_display_name text, p_password_hash text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE uid uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('winfield-bootstrap-super-admin'));
  IF EXISTS (SELECT 1 FROM app.users WHERE winfield_role = 'super_admin') THEN
    RAISE EXCEPTION 'a super admin already exists; bootstrap can only run once' USING ERRCODE = 'check_violation';
  END IF;
  IF COALESCE(length(trim(p_display_name)), 0) = 0 THEN RAISE EXCEPTION 'display name is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_password_hash IS NULL OR p_password_hash NOT LIKE '$argon2id$%' THEN
    RAISE EXCEPTION 'password hash must be argon2id' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO app.users(email, display_name, kind, winfield_role) VALUES (p_email, trim(p_display_name), 'winfield', 'super_admin')
    RETURNING id INTO uid;
  INSERT INTO app.user_credentials(user_id, password_hash) VALUES (uid, p_password_hash);
  INSERT INTO app.audit_log(actor_id, actor_role, action, resource, result, meta)
    VALUES (uid, 'super_admin', 'bootstrap.super_admin', 'user:' || uid, 'allowed', NULL);
  RETURN uid;
END $$;

-- New functions are executable by PUBLIC by default: grant them only to the login service.
REVOKE ALL ON FUNCTION app.auth_profile(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.accept_farm_invite(bytea, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.accept_staff_invite(bytea, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.bootstrap_super_admin(citext, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.auth_profile(uuid) TO app_auth;
GRANT EXECUTE ON FUNCTION app.accept_farm_invite(bytea, uuid, text, text, text) TO app_auth;
GRANT EXECUTE ON FUNCTION app.accept_staff_invite(bytea, text, text, text) TO app_auth;
GRANT EXECUTE ON FUNCTION app.bootstrap_super_admin(citext, text, text) TO app_auth;
-- write_audit lets the login service record sign-in outcomes (already granted in 005); set_config needs no grant.
