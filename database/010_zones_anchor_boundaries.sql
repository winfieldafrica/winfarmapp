-- 010_zones_anchor_boundaries.sql — forward-only, owner decisions of 2026-12-03 on M4. Never edits 001–009.
--  * every farm has a required IANA time zone (times stay UTC; due times are computed in farm-local time)
--  * the stage calendar anchors on the confirmed planting date by default (setting cycle_clock_anchor); the anchor
--    used is recorded on each cycle so a later settings change never moves an in-flight calendar
--  * steps that would already be overdue when generated are flagged for review instead of created (never "missed")
--  * activation requires a block boundary (setting require_block_boundary, default on; enforced by the API)
--  * every change to a system setting is audited (so turning a safeguard off is always on record)

SET search_path = app, public;

-- ───────── Farm time zone ─────────
-- Existing rows get 'UTC' once; the default is then removed so every new farm must state its zone.
ALTER TABLE app.farms ADD COLUMN timezone text NOT NULL DEFAULT 'UTC';
ALTER TABLE app.farms ALTER COLUMN timezone DROP DEFAULT;

CREATE FUNCTION app.trg_farm_timezone_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.timezone) OR NEW.timezone !~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$' THEN
    RAISE EXCEPTION 'timezone must be an IANA time zone name such as Africa/Nairobi (got "%")', NEW.timezone USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER farm_timezone_guard BEFORE INSERT OR UPDATE OF timezone ON app.farms FOR EACH ROW EXECUTE FUNCTION app.trg_farm_timezone_guard();
-- The engine computes due times in the farm's zone, so it reads farms (005 granted SELECT but added no policy).
CREATE POLICY farms_engine ON app.farms FOR SELECT TO app_engine USING (true);

-- ───────── Clock anchor recorded per cycle ─────────
-- Set by the engine when it first schedules the cycle, from the setting cycle_clock_anchor; never changed after.
ALTER TABLE app.crop_cycles ADD COLUMN clock_anchor text CHECK (clock_anchor IN ('planting_date', 'supply_date'));
GRANT UPDATE (clock_anchor) ON app.crop_cycles TO app_engine;

-- Only the engine (or a superuser, e.g. a reviewed migration) may set them: the API role has table-wide UPDATE on
-- crop_cycles for the activation workflow, so a column grant alone cannot keep it out. SECURITY INVOKER on purpose:
-- current_user must be the calling role.
CREATE FUNCTION app.trg_cycle_anchor_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF (NEW.clock_anchor IS DISTINCT FROM OLD.clock_anchor OR NEW.planting_date_confirmed IS DISTINCT FROM OLD.planting_date_confirmed)
     AND current_user <> 'app_engine' AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'only the engine sets the clock anchor and the confirmed planting date' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.clock_anchor IS NOT NULL AND NEW.clock_anchor IS DISTINCT FROM OLD.clock_anchor THEN
    RAISE EXCEPTION 'a cycle''s clock anchor is fixed once its schedule exists' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.planting_date_confirmed IS NOT NULL AND NEW.planting_date_confirmed IS DISTINCT FROM OLD.planting_date_confirmed THEN
    RAISE EXCEPTION 'the confirmed planting date is fixed once recorded (correct it with an amendment)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cycle_anchor_guard BEFORE UPDATE ON app.crop_cycles FOR EACH ROW EXECUTE FUNCTION app.trg_cycle_anchor_guard();

-- ───────── Steps flagged for review (would have been overdue when generated) ─────────
CREATE TABLE app.expected_step_flags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cycle_id     uuid NOT NULL REFERENCES app.crop_cycles(id) ON DELETE CASCADE,
  step_key     text NOT NULL,
  kind         text NOT NULL,
  title        text NOT NULL,
  earliest_at  timestamptz NOT NULL,
  due_at       timestamptz NOT NULL,
  latest_at    timestamptz NOT NULL,
  reason       text NOT NULL,
  generated_at timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cycle_id, step_key)
);
ALTER TABLE app.expected_step_flags ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.expected_step_flags FROM PUBLIC;
GRANT SELECT ON app.expected_step_flags TO app_api, app_readonly;
GRANT SELECT, INSERT ON app.expected_step_flags TO app_engine;
CREATE POLICY step_flags_select ON app.expected_step_flags FOR SELECT TO app_api, app_readonly
  USING (app.is_winfield() OR app.is_farm_member((SELECT c.farm_id FROM app.crop_cycles c WHERE c.id = cycle_id)));
CREATE POLICY step_flags_engine ON app.expected_step_flags FOR ALL TO app_engine USING (true) WITH CHECK (true);

-- ───────── Block boundary shape (full validation and area in the API; this keeps junk out) ─────────
ALTER TABLE app.blocks ADD CONSTRAINT block_boundary_is_polygon
  CHECK (geo_boundary IS NULL OR (geo_boundary->>'type' = 'Polygon' AND jsonb_typeof(geo_boundary->'coordinates') = 'array'));

-- ───────── Settings ─────────
INSERT INTO app.system_settings(key, value) VALUES
  ('cycle_clock_anchor',     '"planting_date"'::jsonb),  -- owner decision 2026-12-03 (overrides the supply-date default)
  ('require_block_boundary', 'true'::jsonb)              -- owner decision 2026-12-03
ON CONFLICT (key) DO NOTHING;

-- Every change to a setting is audited, whoever makes it and however (API, console, or a direct statement).
-- The API passes the person's stated reason in the transaction-local app.setting_reason.
CREATE FUNCTION app.trg_settings_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  IF NEW.value IS DISTINCT FROM OLD.value THEN
    INSERT INTO app.audit_log(actor_id, actor_role, action, resource, farm_id, result, meta)
    VALUES (app.current_user_id(), app.winfield_role(), 'setting.changed', 'system_setting:' || NEW.key, NULL, 'allowed',
            jsonb_build_object('key', NEW.key, 'from', OLD.value, 'to', NEW.value,
                               'reason', NULLIF(current_setting('app.setting_reason', true), '')));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER settings_audit AFTER UPDATE ON app.system_settings FOR EACH ROW EXECUTE FUNCTION app.trg_settings_audit();

REVOKE ALL ON FUNCTION app.trg_farm_timezone_guard(), app.trg_cycle_anchor_guard(), app.trg_settings_audit() FROM PUBLIC;
