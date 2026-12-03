/**
 * M4 integration tests: supply, cycles, activation, overrides, receipt, step generation and the offline
 * entitlement, over HTTP against a freshly migrated database. TEST- demo fixtures only (not agronomy); demo cycles
 * are allowed in this test environment exactly as the review farm needs (setup guide 7.2), and the demo-crop
 * acceptance test switches it off.
 */
import { createDb, createPool } from '@winfield/shared/db';
import { verifyEntitlement } from '@winfield/shared/entitlement';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs helper shared with the root database scripts
import { localUrl, rolePassword } from '../../../scripts/lib/local-db.mjs';
import { testProgram } from '../../../packages/shared/src/program/test-fixture.js';
import { generatePendingSchedules } from '../../worker/src/jobs/schedule.js';
import { type Harness, startHarness } from './harness.js';

let h: Harness;
let enginePool: pg.Pool;
const T: Record<string, string> = {};
const id: Record<string, string> = {};
const post = (url: string, who: string, body?: unknown) => h.call('POST', url, T[who], body ?? {});
const get = (url: string, who: string) => h.call('GET', url, T[who]);
const runWorker = () => generatePendingSchedules(createDb(enginePool));
const setDemo = (on: boolean) =>
  h.admin.query(`UPDATE app.system_settings SET value = $1::jsonb WHERE key = 'allow_demo_cycles'`, [
    JSON.stringify(on),
  ]);
const receipt = (cycleId: string, who: string, over: Record<string, unknown> = {}) =>
  post(`/v1/cycles/${cycleId}/receipt`, who, {
    client_event_id: randomUUID(),
    occurred_at: new Date().toISOString(),
    quantity_received: 990,
    condition: 'TEST',
    planting_date: '2026-03-02',
    ...over,
  });

async function newCycle(farm: string, block: string, who = 'ops1') {
  const sb = await post(`/v1/farms/${farm}/supply-batches`, who, {
    block_id: block,
    crop_id: id.crop,
    nursery_lot_code: 'TEST-LOT',
    quantity: 1000,
    supply_date: '2026-03-01',
  });
  expect(sb.status).toBe(201);
  const c = await post('/v1/cycles', who, { supply_batch_id: sb.body.id });
  expect(c.status).toBe(201);
  return c.body.id as string;
}
async function activate(cycleId: string) {
  expect((await post(`/v1/cycles/${cycleId}/request-activation`, 'ops1')).body.status).toBe(
    'PENDING_ACTIVATION',
  );
  const a = await post(`/v1/cycles/${cycleId}/approve-activation`, 'ops2');
  expect(a.body.status).toBe('ACTIVE');
}

beforeAll(async () => {
  h = await startHarness('winfield_cycles_test');
  enginePool = createPool('app_engine', {
    env: { DATABASE_URL_ENGINE: localUrl(h.db, 'app_engine', rolePassword('app_engine')) },
    max: 2,
  });
  T.agro1 = await h.staff('agro1@wf.test', 'agronomist');
  T.agro2 = await h.staff('agro2@wf.test', 'agronomist');
  T.ops1 = await h.staff('ops1@wf.test', 'operations');
  T.ops2 = await h.staff('ops2@wf.test', 'operations');
  T.analyst = await h.staff('analyst@wf.test', 'analyst');

  // Catalog: TEST- demo crop, approved threat, approved program v1 (second agronomist approves).
  id.crop = (
    await post('/v1/catalog/crops', 'agro1', { name: 'TEST-Crop', cycle_type: 'SHORT_CYCLE', is_demo: true })
  ).body.id;
  const th = await post('/v1/catalog/threats', 'agro1', {
    key: 'TEST-threat',
    name: 'TEST threat',
    kind: 'pest',
    content: {},
  });
  await post(`/v1/catalog/threats/${th.body.id}/approve`, 'agro2');
  id.program = (
    await post('/v1/catalog/programs', 'agro1', { crop_id: id.crop, name: 'TEST-Program' })
  ).body.id;
  const v1 = await post(`/v1/catalog/programs/${id.program}/versions`, 'agro1', {
    content: testProgram('TEST-Crop'),
  });
  await post(`/v1/catalog/program-versions/${v1.body.id}/submit`, 'agro1');
  expect((await post(`/v1/catalog/program-versions/${v1.body.id}/approve`, 'agro2')).body.status).toBe(
    'APPROVED',
  );
  id.v1 = v1.body.id;

  // Two farms, each with an owner and a manager assigned to its block.
  for (const f of ['A', 'B']) {
    id[`farm${f}`] = (await post('/v1/farms', 'ops1', { name: `Farm ${f}`, country: 'KE' })).body.id;
    id[`block${f}`] = (await post(`/v1/farms/${id[`farm${f}`]}/blocks`, 'ops1', { name: `${f}1` })).body.id;
    T[`owner${f}`] = await h.inviteToFarm(id[`farm${f}`]!, T.ops1!, `owner${f}@farm.test`, 'owner');
    T[`mgr${f}`] = await h.inviteToFarm(id[`farm${f}`]!, T[`owner${f}`]!, `mgr${f}@farm.test`, 'manager');
    await h.call('PUT', `/v1/blocks/${id[`block${f}`]}/managers`, T[`owner${f}`], {
      user_ids: [await h.createdUser(`mgr${f}@farm.test`)],
    });
  }
  await setDemo(true);
}, 240_000);
afterAll(async () => {
  await enginePool?.end();
  await h?.close();
});

describe('supply batches and cycle creation', () => {
  it('operations records a supply batch; others cannot; the block must be on the farm', async () => {
    const body = {
      block_id: id.blockA,
      crop_id: id.crop,
      nursery_lot_code: 'TEST-LOT',
      quantity: 1000,
      supply_date: '2026-03-01',
    };
    expect((await post(`/v1/farms/${id.farmA}/supply-batches`, 'ops1', body)).status).toBe(201);
    expect((await post(`/v1/farms/${id.farmA}/supply-batches`, 'analyst', body)).status).toBe(403);
    expect((await post(`/v1/farms/${id.farmA}/supply-batches`, 'ownerA', body)).status).toBe(403);
    expect(
      (await post(`/v1/farms/${id.farmA}/supply-batches`, 'ops1', { ...body, block_id: id.blockB })).body
        .code,
    ).toBe('block_not_on_farm');
  });

  it('a cycle is created DRAFT with the approved program resolved and frozen onto it', async () => {
    id.cycle = await newCycle(id.farmA, id.blockA);
    const c = await get(`/v1/cycles/${id.cycle}`, 'ownerA');
    expect(c.body).toMatchObject({
      status: 'DRAFT',
      program_version_id: id.v1,
      clock_start_date: '2026-03-01',
    });
    expect(c.body.history.map((x: any) => x.status)).toEqual(['DRAFT']);
    const p = await get(`/v1/cycles/${id.cycle}/program`, 'mgrA');
    expect(p.body.content.stages.map((s: any) => s.key)).toEqual(['T1', 'T2']);
  });
});

describe('ACCEPTANCE: no ACTIVE cycle, no operational data (API and database)', () => {
  it('receipt is refused while DRAFT, through the API', async () => {
    expect(await receipt(id.cycle!, 'mgrA')).toMatchObject({
      status: 409,
      body: { code: 'awaiting_activation' },
    });
  });

  it('and directly in the database, as the manager', async () => {
    const mgr = await h.createdUser('mgrA@farm.test'); // looked up before switching to the API role
    await h.admin.query('BEGIN');
    try {
      await h.admin.query('SET LOCAL ROLE app_api');
      await h.admin.query(`SELECT set_config('app.user_id', $1, true)`, [mgr]);
      await expect(
        h.admin.query(
          `INSERT INTO app.events(cycle_id, actor_id, type, occurred_at, payload, client_event_id) VALUES ($1, app.current_user_id(), 'work_log', now(), '{}', gen_random_uuid())`,
          [id.cycle],
        ),
      ).rejects.toThrow(/Awaiting Winfield activation/);
    } finally {
      await h.admin.query('ROLLBACK');
    }
  });
});

describe('supply-batch override (fourth layer)', () => {
  it('an agronomist adds a validated, versioned override before activation; the effective program reflects it', async () => {
    const o = await post(`/v1/cycles/${id.cycle}/overrides`, 'agro1', {
      overrides: { stages: [{ key: 'T2', name: 'TEST stage 2 (supply override)' }] },
      reason: 'TEST: placeholder supply-specific change',
    });
    expect(o.status).toBe(201);
    expect(o.body.override_version).toBe(1);
    expect((await get(`/v1/cycles/${id.cycle}/program`, 'mgrA')).body.content.stages[1].name).toBe(
      'TEST stage 2 (supply override)',
    );
  });

  it('an override that breaks the program is refused with the reason; operations cannot add one', async () => {
    const bad = await post(`/v1/cycles/${id.cycle}/overrides`, 'agro1', {
      overrides: { stages: [{ key: 'T1', duration_days: { min: 9 } }] },
      reason: 'TEST: this one is contradictory',
    });
    expect(bad).toMatchObject({ status: 400, body: { code: 'program_invalid' } });
    expect(bad.body.details).toContainEqual({
      path: 'stages[0].duration_days',
      message: 'must satisfy min <= target <= max (found min 9, target 2, max 3)',
    });
    expect(
      (
        await post(`/v1/cycles/${id.cycle}/overrides`, 'ops1', {
          overrides: {},
          reason: 'TEST: not allowed for ops',
        })
      ).status,
    ).toBe(403);
  });
});

describe('ACCEPTANCE: activation needs two different people', () => {
  it('the requester cannot approve (API), and a second person can', async () => {
    expect((await post(`/v1/cycles/${id.cycle}/request-activation`, 'ops1')).body.status).toBe(
      'PENDING_ACTIVATION',
    );
    expect(await receipt(id.cycle!, 'mgrA')).toMatchObject({
      status: 409,
      body: { code: 'awaiting_activation' },
    });
    expect(await post(`/v1/cycles/${id.cycle}/approve-activation`, 'ops1')).toMatchObject({
      status: 403,
      body: { code: 'two_person_rule' },
    });
    expect((await post(`/v1/cycles/${id.cycle}/approve-activation`, 'ownerA')).status).toBe(403);
    expect((await post(`/v1/cycles/${id.cycle}/approve-activation`, 'agro1')).status).toBe(403);
  });

  it('the requester cannot approve directly in the database either', async () => {
    const ops1 = await h.createdUser('ops1@wf.test');
    await h.admin.query('BEGIN');
    try {
      await h.admin.query('SET LOCAL ROLE app_api');
      await h.admin.query(`SELECT set_config('app.user_id', $1, true)`, [ops1]);
      await expect(
        h.admin.query(`UPDATE app.crop_cycles SET status = 'ACTIVE', approved_by = $1 WHERE id = $2`, [
          ops1,
          id.cycle,
        ]),
      ).rejects.toThrow(/two-person rule/);
    } finally {
      await h.admin.query('ROLLBACK');
    }
  });

  it('approval by a second operations user activates; overrides are now closed', async () => {
    const a = await post(`/v1/cycles/${id.cycle}/approve-activation`, 'ops2');
    expect(a.body).toMatchObject({
      status: 'ACTIVE',
      requested_by: await h.createdUser('ops1@wf.test'),
      approved_by: await h.createdUser('ops2@wf.test'),
    });
    expect(a.body.history.map((x: any) => x.status)).toEqual(['DRAFT', 'PENDING_ACTIVATION', 'ACTIVE']);
    expect(
      (
        await post(`/v1/cycles/${id.cycle}/overrides`, 'agro1', {
          overrides: {},
          reason: 'TEST: too late for an override',
        })
      ).body.code,
    ).toBe('not_draft');
  });
});

describe('expected steps on activation', () => {
  it('the worker builds the calendar from the effective program, once', async () => {
    const r = await runWorker();
    expect(r).toEqual([{ cycle_id: id.cycle, stages: 2, steps: expect.any(Number) }]);
    expect(await runWorker()).toEqual([]); // idempotent
    const steps = (await get(`/v1/cycles/${id.cycle}/steps`, 'mgrA')).body;
    // Receipt is due after activation; this test's supply date lies months earlier, so stage steps sort first.
    expect(steps.find((s: any) => s.step_key === 'RECEIPT')).toMatchObject({
      kind: 'cultural',
      status: 'PENDING',
      cycle_stage_id: null,
    });
    expect(steps.map((s: any) => s.step_key)).toEqual(
      expect.arrayContaining(['T1:feeding:TF1', 'T2:stage_transition', 'T2:health_check:TH2']),
    );
    expect(steps.find((s: any) => s.step_key === 'T2:stage_transition').title).toBe(
      'Confirm entry to stage: TEST stage 2 (supply override)',
    );
    expect(steps.find((s: any) => s.step_key === 'T1:feeding:TF1').critical).toBe(true);
    expect((await get(`/v1/cycles/${id.cycle}`, 'ownerA')).body.projected_end_date).toBe('2026-03-04');
  });
});

describe('receipt confirmation comes after activation', () => {
  it('the manager confirms receipt once; variance against the supply is recorded; a retry is a duplicate', async () => {
    const cid = randomUUID();
    const r = await receipt(id.cycle!, 'mgrA', { client_event_id: cid });
    expect(r).toMatchObject({
      status: 201,
      body: {
        result: 'accepted',
        variance: {
          quantity_supplied: 1000,
          quantity_received: 990,
          quantity_difference: -10,
          supply_date: '2026-03-01',
        },
      },
    });
    expect((await receipt(id.cycle!, 'mgrA', { client_event_id: cid })).body.result).toBe('duplicate');
  });

  it('only a manager of that farm can confirm', async () => {
    expect((await receipt(id.cycle!, 'ownerA')).status).toBe(403);
    expect((await receipt(id.cycle!, 'mgrB')).status).toBe(404);
    expect((await receipt(id.cycle!, 'ops1')).status).toBe(403);
  });
});

describe('ACCEPTANCE: a new program version never changes an in-flight cycle', () => {
  it('approving v2 leaves the active cycle on v1 (program and steps); a new cycle picks up v2', async () => {
    const before = {
      program: (await get(`/v1/cycles/${id.cycle}/program`, 'ownerA')).body,
      steps: (await get(`/v1/cycles/${id.cycle}/steps`, 'ownerA')).body,
    };
    const doc = testProgram('TEST-Crop');
    doc.stages[0]!.name = 'TEST stage 1 renamed in v2';
    const v2 = await post(`/v1/catalog/programs/${id.program}/versions`, 'agro1', { content: doc });
    await post(`/v1/catalog/program-versions/${v2.body.id}/submit`, 'agro1');
    expect((await post(`/v1/catalog/program-versions/${v2.body.id}/approve`, 'agro2')).body.status).toBe(
      'APPROVED',
    );
    expect((await get(`/v1/cycles/${id.cycle}/program`, 'ownerA')).body).toEqual(before.program);
    expect((await get(`/v1/cycles/${id.cycle}/steps`, 'ownerA')).body).toEqual(before.steps);
    const next = await newCycle(id.farmA, id.blockA);
    expect((await get(`/v1/cycles/${next}`, 'ops1')).body.program_version_id).toBe(v2.body.id);
    expect((await get(`/v1/cycles/${next}/program`, 'ops1')).body.content.stages[0].name).toBe(
      'TEST stage 1 renamed in v2',
    );
  });
});

describe('suspension, resumption and termination need reasons; history records them', () => {
  it('suspend with a reason; work during the suspension is refused; resume needs a new reason', async () => {
    expect((await post(`/v1/cycles/${id.cycle}/suspend`, 'ops1', {})).body.code).toBe('validation_failed');
    expect(
      (await post(`/v1/cycles/${id.cycle}/suspend`, 'ops1', { reason: 'TEST contract review' })).body.status,
    ).toBe('SUSPENDED');
    expect(await receipt(id.cycle!, 'mgrA')).toMatchObject({
      status: 409,
      body: { code: 'outside_active_period' },
    });
    expect(
      await post(`/v1/cycles/${id.cycle}/resume`, 'ops2', { reason: 'TEST contract review' }),
    ).toMatchObject({ status: 400, body: { code: 'reason_required' } });
    const r = await post(`/v1/cycles/${id.cycle}/resume`, 'ops2', { reason: 'TEST contract renewed' });
    expect(r.body.status).toBe('ACTIVE');
    expect(r.body.history.slice(-2).map((x: any) => [x.status, x.reason])).toEqual([
      ['SUSPENDED', 'TEST contract review'],
      ['ACTIVE', 'TEST contract renewed'],
    ]);
  });

  it('a farm owner cannot suspend; termination needs a reason and ends recording', async () => {
    expect(
      (await post(`/v1/cycles/${id.cycle}/suspend`, 'ownerA', { reason: 'TEST owner tries' })).status,
    ).toBe(403);
    const other = await newCycle(id.farmA, id.blockA);
    await activate(other);
    const t = await post(`/v1/cycles/${other}/terminate`, 'ops1', { reason: 'TEST crop failure write-off' });
    expect(t.body).toMatchObject({ status: 'TERMINATED', status_reason: 'TEST crop failure write-off' });
    expect((await receipt(other, 'mgrA')).status).toBe(409);
  });
});

describe('ACCEPTANCE: a demo crop cannot be activated on a real farm', () => {
  it('with demo cycles off (the production default) activation is refused, over HTTP', async () => {
    await setDemo(false);
    try {
      const c = await newCycle(id.farmB, id.blockB);
      await post(`/v1/cycles/${c}/request-activation`, 'ops1');
      expect(await post(`/v1/cycles/${c}/approve-activation`, 'ops2')).toMatchObject({
        status: 409,
        body: { code: 'demo_crop' },
      });
      expect((await get(`/v1/cycles/${c}`, 'ops1')).body.status).toBe('PENDING_ACTIVATION');
    } finally {
      await setDemo(true);
    }
  });
});

describe('ACCEPTANCE: signed offline entitlement', () => {
  it("lists the ACTIVE cycles of the manager's blocks, expires after the configured grace, and verifies with the public key", async () => {
    const now = new Date();
    const e = await get('/v1/me/entitlement', 'mgrA');
    expect(e.status).toBe(200);
    expect(e.body.cycles).toEqual([{ cycle_id: id.cycle, farm_id: id.farmA, block_id: id.blockA }]);
    const v = await verifyEntitlement(e.body.token, h.entitlementPublicKey, now);
    expect(v).toMatchObject({ ok: true, cycles: e.body.cycles });
    const days = (Date.parse(e.body.expires_at) - now.getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(14);
  });

  it('the grace period is the setting, not a constant', async () => {
    await h.admin.query(`UPDATE app.system_settings SET value = '3'::jsonb WHERE key = 'offline_grace_days'`);
    try {
      const e = await get('/v1/me/entitlement', 'mgrA');
      expect(Math.round((Date.parse(e.body.expires_at) - Date.now()) / 86_400_000)).toBe(3);
    } finally {
      await h.admin.query(
        `UPDATE app.system_settings SET value = '14'::jsonb WHERE key = 'offline_grace_days'`,
      );
    }
  });

  it('an expired entitlement is refused; a forged one is refused', async () => {
    const e = await get('/v1/me/entitlement', 'mgrA');
    expect(
      await verifyEntitlement(e.body.token, h.entitlementPublicKey, new Date(Date.now() + 15 * 86_400_000)),
    ).toEqual({ ok: false, reason: 'expired' });
    const forger = generateKeyPairSync('ed25519')
      .publicKey.export({ type: 'spki', format: 'pem' })
      .toString();
    expect(await verifyEntitlement(e.body.token, forger, new Date())).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it("another farm's manager is not entitled to farm A's cycle; a suspended cycle drops out", async () => {
    expect((await get('/v1/me/entitlement', 'mgrB')).body.cycles).toEqual([]);
    await post(`/v1/cycles/${id.cycle}/suspend`, 'ops1', { reason: 'TEST second review' });
    expect((await get('/v1/me/entitlement', 'mgrA')).body.cycles).toEqual([]);
    await post(`/v1/cycles/${id.cycle}/resume`, 'ops2', { reason: 'TEST review closed' });
    expect((await get('/v1/me/entitlement', 'ownerA')).body.cycles.map((c: any) => c.cycle_id)).toContain(
      id.cycle,
    );
  });
});

describe('tenancy', () => {
  it("a user from farm B can never read farm A's cycles, program or steps", async () => {
    for (const who of ['ownerB', 'mgrB']) {
      for (const path of [
        `/v1/cycles/${id.cycle}`,
        `/v1/cycles/${id.cycle}/program`,
        `/v1/cycles/${id.cycle}/steps`,
        `/v1/farms/${id.farmA}/cycles`,
        `/v1/farms/${id.farmA}/supply-batches`,
      ]) {
        expect([403, 404], `${who} ${path}`).toContain((await get(path, who)).status);
      }
    }
  });
});
