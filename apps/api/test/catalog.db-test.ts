/**
 * M3 integration tests: crop catalog and program authoring through the API, against a freshly migrated database.
 * Every program here is a TEST- fixture on a demo crop: placeholder values only, not agronomy.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testProgram } from '../../../packages/shared/src/program/test-fixture.js';
import { type Harness, startHarness } from './harness.js';

let h: Harness;
const T: Record<string, string> = {}; // tokens
const id: Record<string, string> = {}; // created ids
const post = (url: string, who: string, body?: unknown) => h.call('POST', url, T[who], body ?? {});
const get = (url: string, who: string) => h.call('GET', url, T[who]);

beforeAll(async () => {
  h = await startHarness('winfield_catalog_test');
  T.agro1 = await h.staff('agro1@wf.test', 'agronomist');
  T.agro2 = await h.staff('agro2@wf.test', 'agronomist');
  T.ops1 = await h.staff('ops1@wf.test', 'operations');
  T.ops2 = await h.staff('ops2@wf.test', 'operations');
  T.analyst = await h.staff('analyst@wf.test', 'analyst');
  T.super = h.superToken;
}, 180_000);
afterAll(async () => {
  await h?.close();
});

describe('crops, varieties and the demo flag', () => {
  it('an agronomist adds a TEST- demo crop; TEST- names must be demo', async () => {
    const c = await post('/v1/catalog/crops', 'agro1', {
      name: 'TEST-Crop',
      cycle_type: 'SHORT_CYCLE',
      is_demo: true,
    });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ name: 'TEST-Crop', is_demo: true, varieties: [] });
    id.crop = c.body.id;
    const bad = await post('/v1/catalog/crops', 'agro1', {
      name: 'TEST-Real',
      cycle_type: 'SHORT_CYCLE',
      is_demo: false,
    });
    expect(bad).toMatchObject({ status: 400, body: { code: 'test_crop_must_be_demo' } });
  });

  it('only agronomists write the catalog; every Winfield role reads it; farms cannot', async () => {
    expect(
      (await post('/v1/catalog/crops', 'ops1', { name: 'TEST-X', cycle_type: 'SHORT_CYCLE', is_demo: true }))
        .status,
    ).toBe(403);
    expect(
      (await post('/v1/catalog/crops', 'super', { name: 'TEST-Y', cycle_type: 'SHORT_CYCLE', is_demo: true }))
        .status,
    ).toBe(403);
    expect((await get('/v1/catalog/crops', 'analyst')).body.map((c: any) => c.name)).toContain('TEST-Crop');
  });

  it('varieties belong to a crop', async () => {
    const v = await post(`/v1/catalog/crops/${id.crop}/varieties`, 'agro1', { name: 'TEST variety' });
    expect(v.status).toBe(201);
    id.variety = v.body.id;
    expect(
      (await get('/v1/catalog/crops', 'agro2')).body.find((c: any) => c.id === id.crop).varieties,
    ).toEqual([{ id: id.variety, name: 'TEST variety' }]);
  });
});

describe('threat library and products: maker-checker', () => {
  it('the author cannot approve their own threat; a second agronomist can', async () => {
    const t = await post('/v1/catalog/threats', 'agro1', {
      key: 'TEST-threat',
      name: 'TEST threat',
      kind: 'pest',
      content: { note: 'TEST fixture' },
    });
    expect(t.status).toBe(201);
    expect(t.body.status).toBe('UNVALIDATED');
    id.threat = t.body.id;
    expect(await post(`/v1/catalog/threats/${id.threat}/approve`, 'agro1')).toMatchObject({
      status: 403,
      body: { code: 'maker_checker' },
    });
    const ok = await post(`/v1/catalog/threats/${id.threat}/approve`, 'agro2');
    expect(ok.body).toMatchObject({ status: 'APPROVED', approved_by: expect.any(String) });
    expect((await post(`/v1/catalog/threats/${id.threat}/approve`, 'ops1')).status).toBe(403);
  });

  it('a second threat for the retirement scenario later', async () => {
    const t = await post('/v1/catalog/threats', 'agro1', {
      key: 'TEST-threat-2',
      name: 'TEST threat 2',
      kind: 'disease',
      content: {},
    });
    id.threat2 = t.body.id;
    expect((await post(`/v1/catalog/threats/${id.threat2}/approve`, 'agro2')).body.status).toBe('APPROVED');
  });
});

describe('program authoring', () => {
  it('creates the crop default program', async () => {
    const p = await post('/v1/catalog/programs', 'agro1', { crop_id: id.crop, name: 'TEST-Program' });
    expect(p.status).toBe(201);
    id.program = p.body.id;
  });

  it('ACCEPTANCE: an invalid document is rejected at save with precise messages', async () => {
    const doc: any = testProgram('TEST-Crop');
    doc.stages[0].targets[0].colour = 'red';
    delete doc.stages[1].scouting;
    const r = await post(`/v1/catalog/programs/${id.program}/versions`, 'agro1', { content: doc });
    expect(r).toMatchObject({ status: 400, body: { code: 'program_invalid' } });
    expect(r.body.details).toEqual(
      expect.arrayContaining([
        {
          path: 'stages[0].targets[0].colour',
          message: 'unknown field "colour" (not defined by the program schema)',
        },
        { path: 'stages[1]', message: 'missing required field "scouting"' },
      ]),
    );
  });

  it('ACCEPTANCE: a contradictory document can be drafted but not submitted, with precise messages', async () => {
    const doc = testProgram('TEST-Crop');
    doc.stages[0]!.targets[0]!.min = 5; // min above max
    doc.stages[0]!.feeding_steps[0]!.critical = false; // no critical control point left
    doc.stages[1]!.feeding_steps[0]!.window_days = [0, 9]; // outside the stage
    const d = await post(`/v1/catalog/programs/${id.program}/versions`, 'agro1', { content: doc });
    expect(d.status).toBe(201);
    expect(d.body.validation.ok).toBe(false);
    const s = await post(`/v1/catalog/program-versions/${d.body.id}/submit`, 'agro1');
    expect(s).toMatchObject({ status: 400, body: { code: 'program_invalid' } });
    expect(s.body.details).toEqual(
      expect.arrayContaining([
        { path: 'stages[0].targets[0] (ec)', message: 'min (5) must be less than max (2)' },
        {
          path: 'stages[1].feeding_steps[0] (TF2).window_days',
          message: 'window ends on day 9, outside the stage (maximum 3 days)',
        },
        {
          path: 'stages',
          message:
            'at least one critical control point is required (a feeding step or health check with critical: true)',
        },
      ]),
    );
    id.badDraft = d.body.id;
  });

  it('a reference to an unknown or unapproved threat is named', async () => {
    const r = await post('/v1/catalog/program-versions/validate', 'analyst', {
      crop_id: id.crop,
      content: testProgram('TEST-Crop', { threatKey: 'TEST-missing' }),
    });
    expect(r.body.ok).toBe(false);
    expect(r.body.issues).toContainEqual({
      path: 'stages[0].scouting.threat_keys[0]',
      message: 'threat "TEST-missing" does not exist in the threat library or is not APPROVED',
    });
  });

  it('the author is stamped by the server, never taken from the document', async () => {
    const doc = testProgram('TEST-Crop');
    doc.provenance.authored_by = '99999999-9999-9999-9999-999999999999';
    const v = await post(`/v1/catalog/programs/${id.program}/versions`, 'agro1', { content: doc });
    expect(v.body.content.provenance.authored_by).toBe(v.body.authored_by);
    expect(v.body.validation).toEqual({ ok: true, issues: [] });
    id.v1 = v.body.id;
  });

  it('only the author edits a draft', async () => {
    expect(
      await h.call('PUT', `/v1/catalog/program-versions/${id.v1}`, T.agro2, {
        content: testProgram('TEST-Crop'),
      }),
    ).toMatchObject({
      status: 403,
      body: { code: 'author_only' },
    });
  });

  it('ACCEPTANCE: the author cannot approve their own version; a second agronomist approves', async () => {
    expect((await post(`/v1/catalog/program-versions/${id.v1}/submit`, 'agro1')).body.status).toBe(
      'IN_REVIEW',
    );
    expect(await post(`/v1/catalog/program-versions/${id.v1}/approve`, 'agro1')).toMatchObject({
      status: 403,
      body: { code: 'maker_checker' },
    });
    expect((await post(`/v1/catalog/program-versions/${id.v1}/approve`, 'ops1')).status).toBe(403);
    // Content is frozen during review, even for the author.
    expect(
      (
        await h.call('PUT', `/v1/catalog/program-versions/${id.v1}`, T.agro1, {
          content: testProgram('TEST-Crop'),
        })
      ).status,
    ).toBe(409);
    const a = await post(`/v1/catalog/program-versions/${id.v1}/approve`, 'agro2');
    expect(a.body).toMatchObject({
      status: 'APPROVED',
      reviewed_by: expect.any(String),
      published_at: expect.any(String),
    });
  });

  it('the author cannot approve even by going through the database directly', async () => {
    await h.admin.query('BEGIN');
    try {
      await h.admin.query(
        `SELECT set_config('app.user_id', (SELECT id::text FROM app.users WHERE email = 'agro1@wf.test'), true)`,
      );
      await h.admin.query(`UPDATE app.program_versions SET status = 'IN_REVIEW' WHERE id = $1`, [
        id.badDraft,
      ]);
      await expect(
        h.admin.query(
          `UPDATE app.program_versions SET status = 'APPROVED', reviewed_by = (SELECT id FROM app.users WHERE email = 'agro1@wf.test') WHERE id = $1`,
          [id.badDraft],
        ),
      ).rejects.toThrow(/maker-checker/);
    } finally {
      await h.admin.query('ROLLBACK');
    }
  });

  it('ACCEPTANCE: an approved version cannot be edited (API and database)', async () => {
    expect(
      await h.call('PUT', `/v1/catalog/program-versions/${id.v1}`, T.agro1, {
        content: testProgram('TEST-Crop'),
      }),
    ).toMatchObject({
      status: 409,
      body: { code: 'not_draft' },
    });
    await expect(
      h.admin.query(`UPDATE app.program_versions SET content = '{}' WHERE id = $1`, [id.v1]),
    ).rejects.toThrow(/immutable/);
  });

  it('a reviewer sends a version back with a reason, which is audited', async () => {
    const v = await post(`/v1/catalog/programs/${id.program}/versions`, 'agro1', { from_version_id: id.v1 });
    await post(`/v1/catalog/program-versions/${v.body.id}/submit`, 'agro1');
    const back = await post(`/v1/catalog/program-versions/${v.body.id}/return`, 'agro2', {
      reason: 'TEST: please re-check stage two',
    });
    expect(back.body.status).toBe('DRAFT');
    const { rows } = await h.admin.query(
      `SELECT meta->>'reason' AS reason FROM app.audit_log WHERE action = 'program_version.returned'`,
    );
    expect(rows).toEqual([{ reason: 'TEST: please re-check stage two' }]);
    id.v2 = v.body.id;
  });

  it('approval re-validates: a threat retired after submission blocks approval', async () => {
    const doc = testProgram('TEST-Crop', { threatKey: 'TEST-threat-2' });
    await h.call('PUT', `/v1/catalog/program-versions/${id.v2}`, T.agro1, { content: doc });
    expect((await post(`/v1/catalog/program-versions/${id.v2}/submit`, 'agro1')).body.status).toBe(
      'IN_REVIEW',
    );
    await post(`/v1/catalog/threats/${id.threat2}/retire`, 'agro2');
    const a = await post(`/v1/catalog/program-versions/${id.v2}/approve`, 'agro2');
    expect(a).toMatchObject({ status: 400, body: { code: 'program_invalid' } });
    expect(a.body.details).toContainEqual({
      path: 'stages[0].scouting.threat_keys[0]',
      message: 'threat "TEST-threat-2" does not exist in the threat library or is not APPROVED',
    });
  });

  it('publishing a new version never changes an approved one', async () => {
    const before = (await get(`/v1/catalog/program-versions/${id.v1}`, 'agro1')).body.content;
    const doc = testProgram('TEST-Crop');
    doc.stages[0]!.name = 'TEST stage renamed in v3';
    const v3 = await post(`/v1/catalog/programs/${id.program}/versions`, 'agro1', { content: doc });
    await post(`/v1/catalog/program-versions/${v3.body.id}/submit`, 'agro1');
    expect((await post(`/v1/catalog/program-versions/${v3.body.id}/approve`, 'agro2')).body.status).toBe(
      'APPROVED',
    );
    expect((await get(`/v1/catalog/program-versions/${id.v1}`, 'agro1')).body.content).toEqual(before);
    id.v3 = v3.body.id;
  });
});

describe('override layers', () => {
  it('a variety program layers on the crop default, field by field', async () => {
    const p = await post('/v1/catalog/programs', 'agro1', {
      crop_id: id.crop,
      variety_id: id.variety,
      name: 'TEST-Program variety layer',
      base_program_id: id.program,
    });
    expect(p.status).toBe(201);
    id.varietyProgram = p.body.id;
    const noBase = await post(`/v1/catalog/programs/${id.varietyProgram}/versions`, 'agro1', {
      content: testProgram('TEST-Crop'),
    });
    expect(noBase).toMatchObject({ status: 400, body: { code: 'invalid_layer' } });
    const v = await post(`/v1/catalog/programs/${id.varietyProgram}/versions`, 'agro1', {
      base_version_id: id.v3,
      overrides: { stages: [{ key: 'T2', duration_days: { max: 5 } }] },
    });
    expect(v.status).toBe(201);
    expect(v.body.content.stages[1].duration_days).toEqual({ min: 1, target: 2, max: 5 });
    expect(v.body.content.stages[0].name).toBe('TEST stage renamed in v3'); // inherited from the base
    await post(`/v1/catalog/program-versions/${v.body.id}/submit`, 'agro1');
    expect((await post(`/v1/catalog/program-versions/${v.body.id}/approve`, 'agro2')).body.status).toBe(
      'APPROVED',
    );
    id.varietyVersion = v.body.id;
  });

  it('layers must be less specific and for the same crop', async () => {
    const r = await post('/v1/catalog/programs', 'agro1', {
      crop_id: id.crop,
      region: 'TEST-region',
      name: 'x',
      base_program_id: id.varietyProgram,
    });
    expect(r).toMatchObject({ status: 400, body: { code: 'invalid_layer' } });
    expect(
      (await post('/v1/catalog/programs', 'agro1', { crop_id: id.crop, name: 'duplicate default' })).body
        .code,
    ).toBe('program_exists');
  });

  it('an override that would break the document is refused with the reason', async () => {
    const r = await post(`/v1/catalog/programs/${id.varietyProgram}/versions`, 'agro1', {
      base_version_id: id.v3,
      overrides: { stages: [{ key: 'T9', $remove: true }] },
    });
    expect(r).toMatchObject({
      status: 400,
      body: {
        code: 'program_invalid',
        details: [{ path: 'overrides', message: 'cannot remove "T9": not in the base version' }],
      },
    });
  });

  it('resolution picks the most specific approved layer', async () => {
    expect(
      (
        await h.call(
          'GET',
          `/v1/catalog/programs/resolve?crop_id=${id.crop}&variety_id=${id.variety}`,
          T.ops1,
        )
      ).body,
    ).toEqual({
      program_id: id.varietyProgram,
      version_id: id.varietyVersion,
      version_no: 1,
      layer: 'variety',
    });
    expect(
      (await h.call('GET', `/v1/catalog/programs/resolve?crop_id=${id.crop}`, T.ops1)).body,
    ).toMatchObject({ program_id: id.program, version_id: id.v3, layer: 'crop' });
  });
});

describe('ACCEPTANCE: a demo crop cannot be activated on a real farm', () => {
  it('activating a cycle of the TEST- demo program on a real farm is refused; it works only where demo cycles are allowed', async () => {
    const farm = await post('/v1/farms', 'ops1', {
      name: 'Real Farm',
      country: 'KE',
      timezone: 'Africa/Nairobi',
    });
    const block = await post(`/v1/farms/${farm.body.id}/blocks`, 'ops1', { name: 'B1' });
    const ops = async (email: string) =>
      (await h.admin.query('SELECT id FROM app.users WHERE email = $1', [email])).rows[0].id as string;
    const [ops1, ops2] = [await ops('ops1@wf.test'), await ops('ops2@wf.test')];
    // Supply and cycle APIs arrive in M4; here the same statements run as app_api with each person's identity.
    const activate = async () => {
      await h.admin.query('BEGIN');
      try {
        await h.admin.query('SET LOCAL ROLE app_api');
        await h.admin.query(`SELECT set_config('app.user_id', $1, true)`, [ops1]);
        const sb = await h.admin.query(
          `INSERT INTO app.supply_batches(farm_id, block_id, crop_id, nursery_lot_code, quantity, supply_date, created_by)
           VALUES ($1, $2, $3, 'TEST-LOT', 1, current_date, $4) RETURNING id`,
          [farm.body.id, block.body.id, id.crop, ops1],
        );
        const cy = await h.admin.query(
          `INSERT INTO app.crop_cycles(farm_id, block_id, supply_batch_id, program_version_id, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [farm.body.id, block.body.id, sb.rows[0].id, id.v3, ops1],
        );
        await h.admin.query(`UPDATE app.crop_cycles SET status = 'PENDING_ACTIVATION' WHERE id = $1`, [
          cy.rows[0].id,
        ]);
        await h.admin.query(`SELECT set_config('app.user_id', $1, true)`, [ops2]);
        await h.admin.query(`UPDATE app.crop_cycles SET status = 'ACTIVE', approved_by = $1 WHERE id = $2`, [
          ops2,
          cy.rows[0].id,
        ]);
        return 'ACTIVE';
      } catch (e) {
        return (e as Error).message;
      } finally {
        await h.admin.query('ROLLBACK');
      }
    };
    expect(await activate()).toMatch(/demo crops cannot be activated/);
    // Control: the same steps succeed only when the environment explicitly allows demo cycles (setup guide 7.2).
    await h.admin.query(
      `UPDATE app.system_settings SET value = 'true'::jsonb WHERE key = 'allow_demo_cycles'`,
    );
    try {
      expect(await activate()).toBe('ACTIVE');
    } finally {
      await h.admin.query(
        `UPDATE app.system_settings SET value = 'false'::jsonb WHERE key = 'allow_demo_cycles'`,
      );
    }
  });

  it('a demo crop can never be turned into a real one', async () => {
    await expect(
      h.admin.query(`UPDATE app.crops SET is_demo = false WHERE id = $1`, [id.crop]),
    ).rejects.toThrow(/can never become a real crop/);
  });
});

describe('farm users and the catalog', () => {
  it('a farm owner has no access to the Winfield catalog', async () => {
    const farm = await post('/v1/farms', 'ops1', {
      name: 'Owner Farm',
      country: 'KE',
      timezone: 'Africa/Nairobi',
    });
    await post(`/v1/farms/${farm.body.id}/invites`, 'ops1', { email: 'owner@farm.test', farm_role: 'owner' });
    const m = [...h.mailer.sent].reverse().find((x) => x.to === 'owner@farm.test')!;
    const token = /#token=([A-Za-z0-9_-]+)/.exec(m.text)![1];
    await h.call('POST', '/v1/invites/accept', undefined, {
      token,
      display_name: 'Owner',
      password: 'correct horse battery staple',
    });
    const owner = await h.signIn('owner@farm.test');
    expect((await h.call('GET', '/v1/catalog/crops', owner)).status).toBe(403);
    expect((await h.call('GET', `/v1/catalog/program-versions/${id.v1}`, owner)).status).toBe(403);
  });
});
