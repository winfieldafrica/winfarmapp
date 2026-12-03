-- 009_supply_activation.sql — forward-only additions for M4 (supply, activation, entitlement, step generation).
-- Never edits 001–008. Adds the supply-batch override layer, reasons in the status history, a required reason for
-- every suspension, resumption and termination, and the settings the step generator reads.

SET search_path = app, public;

-- ───────── Supply-batch override layer (spec §4.1 #4, §3.3) ─────────
-- The program snapshot is frozen onto the cycle when it is created (003). An agronomist may then record per-supply
-- overrides, tied to that one cycle, before activation is requested. Append-only and versioned: the highest
-- version is in force. The effective program = snapshot + latest overlay (merged and validated by the API).
-- After activation, changes are amendments (spec §3.5), never overrides.
CREATE TABLE app.cycle_overrides (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cycle_id   uuid NOT NULL REFERENCES app.crop_cycles(id) ON DELETE CASCADE,
  version_no int  NOT NULL CHECK (version_no >= 1),
  overrides  jsonb NOT NULL,
  reason     text NOT NULL CHECK (length(reason) >= 10),
  created_by uuid NOT NULL REFERENCES app.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cycle_id, version_no)
);
CREATE TRIGGER cycle_overrides_immutable BEFORE UPDATE OR DELETE ON app.cycle_overrides FOR EACH ROW EXECUTE FUNCTION app.trg_immutable();
CREATE TRIGGER cycle_overrides_no_truncate BEFORE TRUNCATE ON app.cycle_overrides FOR EACH STATEMENT EXECUTE FUNCTION app.trg_immutable();

CREATE FUNCTION app.trg_cycle_override_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE s text; next_no int;
BEGIN
  SELECT status INTO s FROM app.crop_cycles WHERE id = NEW.cycle_id FOR UPDATE;
  IF s IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'supply-batch overrides can only be recorded while the cycle is DRAFT (found %); after activation use an amendment', COALESCE(s, 'none')
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_by := COALESCE(app.current_user_id(), NEW.created_by);
  SELECT COALESCE(max(version_no), 0) + 1 INTO next_no FROM app.cycle_overrides WHERE cycle_id = NEW.cycle_id;
  NEW.version_no := next_no;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER cycle_override_guard BEFORE INSERT ON app.cycle_overrides FOR EACH ROW EXECUTE FUNCTION app.trg_cycle_override_guard();

ALTER TABLE app.cycle_overrides ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.cycle_overrides FROM PUBLIC;
GRANT SELECT, INSERT ON app.cycle_overrides TO app_api;
GRANT SELECT ON app.cycle_overrides TO app_engine, app_readonly;
CREATE POLICY cycle_overrides_select ON app.cycle_overrides FOR SELECT TO app_api, app_readonly
  USING (app.is_winfield() OR app.is_farm_member((SELECT c.farm_id FROM app.crop_cycles c WHERE c.id = cycle_id)));
CREATE POLICY cycle_overrides_insert ON app.cycle_overrides FOR INSERT TO app_api
  WITH CHECK (created_by = app.current_user_id() AND app.has_winfield_role('{agronomist}'));
CREATE POLICY cycle_overrides_engine ON app.cycle_overrides FOR SELECT TO app_engine USING (true);

-- ───────── Status history carries the reason for each change ─────────
ALTER TABLE app.cycle_status_history ADD COLUMN reason text;

-- Replaces the 003 version: same behaviour, plus the reason recorded with each status change.
CREATE OR REPLACE FUNCTION app.trg_cycle_history() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO app.cycle_status_history(cycle_id, status, changed_by, reason)
    VALUES (NEW.id, NEW.status, app.current_user_id(), CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE NEW.status_reason END);
  END IF;
  RETURN NULL;
END $$;

-- Suspension, resumption and termination each need their own written reason (spec §3.2, owner instruction):
-- the reason must be present and new for this change, so a stale reason from an earlier change cannot be reused.
-- (003 already requires a reason for SUSPENDED and TERMINATED; this adds resumption and freshness.)
CREATE FUNCTION app.trg_cycle_reason_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND (NEW.status IN ('SUSPENDED', 'TERMINATED') OR (OLD.status = 'SUSPENDED' AND NEW.status = 'ACTIVE')) THEN
    IF COALESCE(length(trim(NEW.status_reason)), 0) < 5 THEN
      RAISE EXCEPTION 'a reason is required when moving a cycle from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status_reason IS NOT DISTINCT FROM OLD.status_reason THEN
      RAISE EXCEPTION 'give a new reason for this change (% -> %)', OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cycle_reason_guard BEFORE UPDATE ON app.crop_cycles FOR EACH ROW EXECUTE FUNCTION app.trg_cycle_reason_guard();

-- ───────── Settings read by the step generator (proposals, changeable without a release) ─────────
INSERT INTO app.system_settings(key, value) VALUES
  ('receipt_due_hours', '48'::jsonb),   -- receipt confirmation due this long after activation (or the clock start, if later)
  ('step_grace_hours',  '0'::jsonb)     -- grace after a step's latest time before it counts as MISSED
ON CONFLICT (key) DO NOTHING;

-- Farm users cannot read system_settings; the entitlement they receive must still follow the setting.
-- This exposes exactly one value, nothing else.
CREATE FUNCTION app.offline_grace_days() RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT (value)::text::numeric FROM app.system_settings WHERE key = 'offline_grace_days'
$$;

REVOKE ALL ON FUNCTION app.trg_cycle_override_guard(), app.trg_cycle_reason_guard(), app.offline_grace_days() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.offline_grace_days() TO app_api;
