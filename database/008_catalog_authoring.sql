-- 008_catalog_authoring.sql — forward-only additions for M3 (crop catalog and program authoring).
-- Never edits 001–007. Closes two maker-checker gaps in program authoring, adds maker-checker to the threat and
-- product libraries (programs may only reference APPROVED entries), override layers, and demo-crop safety.

SET search_path = app, public;

-- ───────── Demo crops ─────────
-- Test fixtures are named "TEST-…"; such a crop can never be a real (non-demo) crop.
ALTER TABLE app.crops ADD CONSTRAINT test_named_crops_are_demo CHECK (name NOT ILIKE 'TEST-%' OR is_demo);

-- A demo crop can never become real (that would let demo content reach a real farm). The safe direction
-- (marking a real crop as demo, which only restricts activation) stays allowed, as the baseline suite relies on.
-- cycle_type is fixed at creation: a program's stages are shaped by it.
CREATE FUNCTION app.trg_crop_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  IF OLD.is_demo AND NOT NEW.is_demo THEN
    RAISE EXCEPTION 'a demo crop can never become a real crop' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.cycle_type IS DISTINCT FROM OLD.cycle_type THEN
    RAISE EXCEPTION 'cycle_type is fixed when a crop is created' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER crop_guard BEFORE UPDATE ON app.crops FOR EACH ROW EXECUTE FUNCTION app.trg_crop_guard();

-- ───────── Threat library and products: maker-checker ─────────
-- Program semantic validation accepts only APPROVED threats and products, so their approval needs a second person,
-- exactly like programs. Approved entries are immutable (to change one, retire it and add a new entry).
ALTER TABLE app.threats
  ADD COLUMN created_by  uuid REFERENCES app.users(id),
  ADD COLUMN approved_by uuid REFERENCES app.users(id),
  ADD COLUMN approved_at timestamptz;
ALTER TABLE app.products
  ADD COLUMN created_by  uuid REFERENCES app.users(id),
  ADD COLUMN approved_by uuid REFERENCES app.users(id),
  ADD COLUMN approved_at timestamptz;

CREATE FUNCTION app.trg_catalog_item_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE me uuid := app.current_user_id(); role_r text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'UNVALIDATED' THEN RAISE EXCEPTION 'new % entries must start as UNVALIDATED', TG_TABLE_NAME; END IF;
    NEW.created_by := COALESCE(me, NEW.created_by);
    IF NEW.created_by IS NULL THEN RAISE EXCEPTION 'created_by is required'; END IF;
    NEW.approved_by := NULL; NEW.approved_at := NULL;
    RETURN NEW;
  END IF;

  IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN RAISE EXCEPTION 'created_by can never change'; END IF;
  IF TG_TABLE_NAME = 'threats' AND to_jsonb(NEW)->>'key' IS DISTINCT FROM to_jsonb(OLD)->>'key' THEN
    RAISE EXCEPTION 'a threat key can never change (programs refer to it)';
  END IF;

  IF OLD.status IN ('APPROVED', 'RETIRED') THEN
    IF NEW.content IS DISTINCT FROM OLD.content OR NEW.name IS DISTINCT FROM OLD.name OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
      RAISE EXCEPTION 'approved % entries are immutable: retire it and add a new entry', TG_TABLE_NAME;
    END IF;
    IF NEW.status <> OLD.status AND NOT (OLD.status = 'APPROVED' AND NEW.status = 'RETIRED') THEN
      RAISE EXCEPTION 'illegal status change % -> %', OLD.status, NEW.status;
    END IF;
    RETURN NEW;
  END IF;

  -- OLD is UNVALIDATED
  IF NEW.status = 'APPROVED' THEN
    IF me IS NULL THEN RAISE EXCEPTION 'approval needs a signed-in approver'; END IF;
    IF me = OLD.created_by THEN RAISE EXCEPTION 'maker-checker: the approver must be a different person from the author'; END IF;
    SELECT winfield_role INTO role_r FROM app.users WHERE id = me AND is_active;
    IF role_r IS DISTINCT FROM 'agronomist' THEN RAISE EXCEPTION 'only an active Winfield agronomist can approve % entries', TG_TABLE_NAME; END IF;
    NEW.approved_by := me; NEW.approved_at := now();
  ELSIF NEW.status = 'RETIRED' THEN
    RAISE EXCEPTION 'only APPROVED entries can be retired';
  ELSE
    IF NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
      RAISE EXCEPTION 'approval fields change only through approval';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER threat_guard  BEFORE INSERT OR UPDATE ON app.threats  FOR EACH ROW EXECUTE FUNCTION app.trg_catalog_item_guard();
CREATE TRIGGER product_guard BEFORE INSERT OR UPDATE ON app.products FOR EACH ROW EXECUTE FUNCTION app.trg_catalog_item_guard();

-- ───────── Programs: one per scope, override layers (spec §4.1) ─────────
-- Scope = (crop, variety, region). Crop default: no variety, no region. A variety or region program is an
-- override layer of a strictly less specific base program of the same crop.
ALTER TABLE app.crop_programs ADD COLUMN base_program_id uuid REFERENCES app.crop_programs(id);
CREATE UNIQUE INDEX one_program_per_scope ON app.crop_programs (crop_id, variety_id, region) NULLS NOT DISTINCT;

CREATE FUNCTION app.trg_crop_program_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE b app.crop_programs;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.crop_id IS DISTINCT FROM OLD.crop_id OR NEW.variety_id IS DISTINCT FROM OLD.variety_id
       OR NEW.region IS DISTINCT FROM OLD.region OR NEW.base_program_id IS DISTINCT FROM OLD.base_program_id) THEN
    RAISE EXCEPTION 'a program''s crop, variety, region and base are fixed when it is created';
  END IF;
  IF NEW.variety_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.varieties v WHERE v.id = NEW.variety_id AND v.crop_id = NEW.crop_id) THEN
    RAISE EXCEPTION 'the variety does not belong to this crop';
  END IF;
  IF NEW.variety_id IS NULL AND NEW.region IS NULL THEN
    IF NEW.base_program_id IS NOT NULL THEN RAISE EXCEPTION 'a crop default program has no base program'; END IF;
  ELSE
    IF NEW.base_program_id IS NULL THEN RAISE EXCEPTION 'a variety or region program must name its base program (an override layer)'; END IF;
    SELECT * INTO b FROM app.crop_programs WHERE id = NEW.base_program_id;
    IF b.crop_id IS DISTINCT FROM NEW.crop_id THEN RAISE EXCEPTION 'the base program must be for the same crop'; END IF;
    IF NOT ((b.variety_id IS NULL OR b.variety_id IS NOT DISTINCT FROM NEW.variety_id)
            AND (b.region IS NULL OR b.region IS NOT DISTINCT FROM NEW.region)
            AND (b.variety_id, b.region) IS DISTINCT FROM (NEW.variety_id, NEW.region)) THEN
      RAISE EXCEPTION 'the base program must be strictly less specific (crop default, or the same variety/region with fewer layers)';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER crop_program_guard BEFORE INSERT OR UPDATE ON app.crop_programs FOR EACH ROW EXECUTE FUNCTION app.trg_crop_program_guard();

-- An override version records its base version and the overlay; content holds the merged, validated document.
ALTER TABLE app.program_versions
  ADD COLUMN base_version_id uuid REFERENCES app.program_versions(id),
  ADD COLUMN overrides jsonb,
  ADD CONSTRAINT overrides_need_base CHECK ((base_version_id IS NULL) = (overrides IS NULL));

-- Maker-checker hardening (runs after program_version_guard from 003):
--  * only the author edits a draft or submits it for review (an editor would otherwise approve their own changes);
--  * content is frozen while IN_REVIEW: the reviewer approves exactly what was submitted (send back to DRAFT to edit);
--  * override versions must layer on an APPROVED version of the program's base program.
CREATE FUNCTION app.trg_program_version_authoring_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE me uuid := app.current_user_id(); base_prog uuid; bv app.program_versions;
BEGIN
  SELECT base_program_id INTO base_prog FROM app.crop_programs WHERE id = NEW.program_id;
  IF base_prog IS NOT NULL AND NEW.base_version_id IS NULL THEN
    RAISE EXCEPTION 'versions of an override program must layer on a base version';
  END IF;
  IF NEW.base_version_id IS NOT NULL THEN
    IF base_prog IS NULL THEN RAISE EXCEPTION 'only override programs have a base version'; END IF;
    SELECT * INTO bv FROM app.program_versions WHERE id = NEW.base_version_id;
    IF bv.program_id IS DISTINCT FROM base_prog THEN RAISE EXCEPTION 'the base version must belong to the base program'; END IF;
    IF (TG_OP = 'INSERT' OR NEW.status IN ('IN_REVIEW', 'APPROVED')) AND NEW.status <> 'RETIRED' AND bv.status <> 'APPROVED' THEN
      RAISE EXCEPTION 'the base version must be APPROVED (found %)', bv.status;
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN RETURN NEW; END IF;

  IF NEW.base_version_id IS DISTINCT FROM OLD.base_version_id AND OLD.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'the base version can only change while DRAFT';
  END IF;
  IF OLD.status IN ('APPROVED', 'RETIRED') AND NEW.overrides IS DISTINCT FROM OLD.overrides THEN
    RAISE EXCEPTION 'approved program versions are immutable — create a new version instead';
  END IF;
  IF OLD.status = 'IN_REVIEW' AND (NEW.content IS DISTINCT FROM OLD.content OR NEW.overrides IS DISTINCT FROM OLD.overrides) THEN
    RAISE EXCEPTION 'content is frozen while IN_REVIEW: send the version back to DRAFT to change it';
  END IF;
  IF me IS NOT NULL AND me <> OLD.authored_by THEN
    IF OLD.status = 'DRAFT' AND (NEW.content IS DISTINCT FROM OLD.content OR NEW.overrides IS DISTINCT FROM OLD.overrides
                                 OR NEW.base_version_id IS DISTINCT FROM OLD.base_version_id) THEN
      RAISE EXCEPTION 'only the author can edit a draft';
    END IF;
    IF OLD.status = 'DRAFT' AND NEW.status = 'IN_REVIEW' THEN RAISE EXCEPTION 'only the author can submit a version for review'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER program_version_authoring_guard BEFORE INSERT OR UPDATE ON app.program_versions
  FOR EACH ROW EXECUTE FUNCTION app.trg_program_version_authoring_guard();

REVOKE ALL ON FUNCTION app.trg_crop_guard(), app.trg_catalog_item_guard(), app.trg_crop_program_guard(),
  app.trg_program_version_authoring_guard() FROM PUBLIC;
