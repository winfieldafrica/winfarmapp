import { Inject, Injectable } from '@nestjs/common';
import type { api } from '@winfield/shared';
import {
  applyOverrides,
  type Issue,
  type SemanticContext,
  validateProgram,
  validateSchema,
} from '@winfield/shared/program';
import type { Identity } from '../auth/access.js';
import { AuditService } from '../common/audit.service.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import { DbService, type Tx } from '../db/db.service.js';

type Library = 'threats' | 'products';
type CreateVersion =
  | { content: unknown }
  | { from_version_id: string }
  | { base_version_id: string; overrides: Record<string, unknown> };
type UpdateVersion =
  { content: unknown } | { overrides: Record<string, unknown>; base_version_id?: string | undefined };

const invalid = (issues: Issue[], what = 'The program content is not valid.') =>
  new ApiError(400, 'program_invalid', what, issues);
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Database refusals (008 triggers, constraints, row-level security) mapped to user-safe errors. */
function mapDbError(err: unknown): never {
  if (err instanceof ApiError) throw err; // already a user-facing error from this service
  const e = err as { code?: string; message?: string; constraint?: string };
  const msg = e.message ?? '';
  if (msg.includes('maker-checker'))
    throw new ApiError(
      403,
      'maker_checker',
      'The author cannot approve their own work: a second agronomist must approve it.',
    );
  if (msg.includes('only the author')) throw new ApiError(403, 'author_only', 'Only the author can do this.');
  if (msg.includes('frozen while IN_REVIEW'))
    throw conflict(
      'frozen_in_review',
      'This version is in review and cannot be changed. Send it back to draft first.',
    );
  if (msg.includes('immutable'))
    throw conflict('immutable', 'Approved entries cannot be changed. Create a new version instead.');
  if (msg.includes('only an active Winfield agronomist'))
    throw forbidden('Only a Winfield agronomist can approve this.');
  if (e.constraint === 'test_named_crops_are_demo')
    throw badRequest('test_crop_must_be_demo', 'A crop named TEST-… must be a demo crop.');
  if (e.constraint === 'one_program_per_scope')
    throw conflict('program_exists', 'A program already exists for this crop, variety and region.');
  if (e.code === '23505') throw conflict('already_exists', 'An entry with this name or key already exists.');
  if (e.code === '42501') throw forbidden();
  if (
    /base program|base version|variety does not belong|strictly less specific|has no base|must name its base|must layer/.test(
      msg,
    )
  ) {
    throw badRequest('invalid_layer', msg.replace(/^ERROR:\s*/, ''));
  }
  throw err;
}

@Injectable()
export class CatalogService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private run<T>(me: Identity, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withUser(me.userId, fn).catch(mapDbError);
  }

  // ───────── Crops and varieties ─────────
  async listCrops(me: Identity) {
    return this.run(me, async (tx) => {
      const crops = await tx
        .selectFrom('crops')
        .select(['id', 'name', 'cycle_type', 'is_demo', 'is_active'])
        .orderBy('name')
        .execute();
      const varieties = await tx
        .selectFrom('varieties')
        .select(['id', 'name', 'crop_id'])
        .orderBy('name')
        .execute();
      return crops.map((c) => ({
        ...c,
        varieties: varieties.filter((v) => v.crop_id === c.id).map(({ id, name }) => ({ id, name })),
      }));
    });
  }

  createCrop(me: Identity, input: { name: string; cycle_type: string; is_demo: boolean }) {
    return this.run(me, (tx) =>
      tx
        .insertInto('crops')
        .values(input)
        .returning(['id', 'name', 'cycle_type', 'is_demo', 'is_active'])
        .executeTakeFirstOrThrow(),
    ).then((c) => ({ ...c, varieties: [] }));
  }

  createVariety(me: Identity, cropId: string, name: string) {
    return this.run(me, async (tx) => {
      const crop = await tx.selectFrom('crops').select('id').where('id', '=', cropId).executeTakeFirst();
      if (!crop) throw notFound();
      return tx
        .insertInto('varieties')
        .values({ crop_id: cropId, name })
        .returning(['id', 'name', 'crop_id'])
        .executeTakeFirstOrThrow();
    });
  }

  // ───────── Threat library and products (maker-checker in 008) ─────────
  listLibrary(me: Identity, table: Library) {
    return this.run(me, (tx) => tx.selectFrom(table).selectAll().orderBy('name').execute());
  }

  createEntry(me: Identity, table: Library, input: Record<string, unknown>) {
    return this.run(me, (tx) =>
      table === 'threats'
        ? tx
            .insertInto('threats')
            .values({
              ...(input as { key: string; name: string; kind: string; content: object }),
              content: JSON.stringify(input['content']),
            })
            .returningAll()
            .executeTakeFirstOrThrow()
        : tx
            .insertInto('products')
            .values({
              ...(input as { name: string; kind: string; content: object }),
              content: JSON.stringify(input['content']),
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
    );
  }

  setEntryStatus(me: Identity, table: Library, id: string, status: 'APPROVED' | 'RETIRED') {
    return this.run(me, async (tx) => {
      const row = await tx
        .updateTable(table)
        .set({ status })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirst();
      if (!row) throw notFound();
      return row;
    });
  }

  // ───────── Programs ─────────
  async listPrograms(me: Identity) {
    return this.run(me, async (tx) => {
      const programs = await tx.selectFrom('crop_programs').selectAll().orderBy('name').execute();
      const versions = await tx
        .selectFrom('program_versions')
        .select(['id', 'program_id', 'version_no', 'status'])
        .orderBy('version_no')
        .execute();
      return programs.map((p) => ({
        ...p,
        versions: versions
          .filter((v) => v.program_id === p.id)
          .map(({ id, version_no, status }) => ({ id, version_no, status })),
      }));
    });
  }

  async getProgram(me: Identity, programId: string) {
    const all = await this.listPrograms(me);
    const p = all.find((x) => x.id === programId);
    if (!p) throw notFound();
    return p;
  }

  createProgram(me: Identity, input: api.ProgramCreate) {
    return this.run(me, (tx) =>
      tx
        .insertInto('crop_programs')
        .values({
          crop_id: input.crop_id,
          variety_id: input.variety_id ?? null,
          region: input.region ?? null,
          name: input.name,
          base_program_id: input.base_program_id ?? null,
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    ).then((p) => ({ ...p, versions: [] }));
  }

  /** Crop facts and the APPROVED threat keys and product ids that program content may reference. */
  private async context(
    tx: Tx,
    programId: string,
  ): Promise<{ ctx: SemanticContext; baseProgramId: string | null }> {
    const p = await tx
      .selectFrom('crop_programs')
      .innerJoin('crops', 'crops.id', 'crop_programs.crop_id')
      .select(['crops.name as crop_name', 'crops.cycle_type', 'crop_programs.base_program_id'])
      .where('crop_programs.id', '=', programId)
      .executeTakeFirst();
    if (!p) throw notFound();
    const threats = await tx.selectFrom('threats').select('key').where('status', '=', 'APPROVED').execute();
    const products = await tx.selectFrom('products').select('id').where('status', '=', 'APPROVED').execute();
    return {
      ctx: {
        cropName: p.crop_name,
        cycleType: p.cycle_type,
        approvedThreatKeys: new Set(threats.map((t) => t.key)),
        approvedProductIds: new Set(products.map((x) => x.id)),
      },
      baseProgramId: p.base_program_id,
    };
  }

  /** Builds the stored content for a draft: full content, a copy, or base + overrides merged. Author is stamped. */
  private async materialise(
    tx: Tx,
    me: Identity,
    req: CreateVersion | UpdateVersion,
    current?: { base_version_id: string | null },
  ) {
    let content: unknown;
    let overrides: Record<string, unknown> | null = null;
    let baseVersionId: string | null = null;
    if ('content' in req) {
      content = structuredClone(req.content);
    } else if ('from_version_id' in req) {
      const src = await tx
        .selectFrom('program_versions')
        .select(['content', 'overrides', 'base_version_id'])
        .where('id', '=', req.from_version_id)
        .executeTakeFirst();
      if (!src) throw notFound('The version to copy was not found.');
      content = structuredClone(src.content);
      overrides = (src.overrides as Record<string, unknown> | null) ?? null;
      baseVersionId = src.base_version_id;
    } else {
      baseVersionId = req.base_version_id ?? current?.base_version_id ?? null;
      if (!baseVersionId) throw badRequest('invalid_layer', 'An override needs a base version.');
      const base = await tx
        .selectFrom('program_versions')
        .select(['content', 'status'])
        .where('id', '=', baseVersionId)
        .executeTakeFirst();
      if (!base) throw notFound('The base version was not found.');
      overrides = req.overrides;
      try {
        content = applyOverrides(base.content, overrides);
      } catch (e) {
        throw invalid(
          [{ path: 'overrides', message: (e as Error).message }],
          'The overrides cannot be applied to the base version.',
        );
      }
    }
    if (
      typeof content === 'object' &&
      content !== null &&
      typeof (content as { provenance?: unknown }).provenance === 'object' &&
      (content as { provenance: unknown }).provenance !== null
    ) {
      (content as { provenance: Record<string, unknown> }).provenance['authored_by'] = me.userId; // never trusted from the client
    }
    const issues = validateSchema(content);
    if (issues.length) throw invalid(issues);
    return { content, overrides, baseVersionId };
  }

  async createVersion(me: Identity, programId: string, req: CreateVersion) {
    const id = await this.run(me, async (tx) => {
      const { baseProgramId } = await this.context(tx, programId);
      const m = await this.materialise(tx, me, req);
      if (baseProgramId && !m.baseVersionId)
        throw badRequest(
          'invalid_layer',
          'This is an override program: start the version from a base version and overrides.',
        );
      const last = await tx
        .selectFrom('program_versions')
        .select((eb) => eb.fn.max('version_no').as('n'))
        .where('program_id', '=', programId)
        .executeTakeFirst();
      const row = await tx
        .insertInto('program_versions')
        .values({
          program_id: programId,
          version_no: (last?.n ?? 0) + 1,
          content: JSON.stringify(m.content),
          overrides: m.overrides === null ? null : JSON.stringify(m.overrides),
          base_version_id: m.baseVersionId,
          authored_by: me.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    return this.getVersion(me, id);
  }

  async getVersion(me: Identity, versionId: string) {
    return this.run(me, async (tx) => {
      const v = await tx
        .selectFrom('program_versions')
        .selectAll()
        .where('id', '=', versionId)
        .executeTakeFirst();
      if (!v) throw notFound();
      const { ctx } = await this.context(tx, v.program_id);
      return {
        id: v.id,
        program_id: v.program_id,
        version_no: v.version_no,
        status: v.status,
        authored_by: v.authored_by,
        reviewed_by: v.reviewed_by,
        published_at: iso(v.published_at),
        base_version_id: v.base_version_id,
        overrides: v.overrides,
        content: v.content,
        validation: validateProgram(v.content, ctx), // live: shows what submission or approval would say now
      };
    });
  }

  async updateVersion(me: Identity, versionId: string, req: UpdateVersion) {
    await this.run(me, async (tx) => {
      const v = await tx
        .selectFrom('program_versions')
        .select(['status', 'authored_by', 'base_version_id', 'program_id'])
        .where('id', '=', versionId)
        .forUpdate()
        .executeTakeFirst();
      if (!v) throw notFound();
      if (v.status !== 'DRAFT') throw conflict('not_draft', 'Only a draft can be edited.');
      if (v.authored_by !== me.userId)
        throw new ApiError(403, 'author_only', 'Only the author can edit a draft.');
      const m = await this.materialise(tx, me, req, v);
      await tx
        .updateTable('program_versions')
        .set({
          content: JSON.stringify(m.content),
          overrides: m.overrides === null ? null : JSON.stringify(m.overrides),
          base_version_id: m.baseVersionId,
        })
        .where('id', '=', versionId)
        .execute();
    });
    return this.getVersion(me, versionId);
  }

  /** Full schema + semantic validation (addendum §D) for submission and approval; refuses with every issue. */
  private async requireValid(tx: Tx, programId: string, content: unknown) {
    const { ctx } = await this.context(tx, programId);
    const r = validateProgram(content, ctx);
    if (!r.ok) throw invalid(r.issues, 'The program fails validation and cannot be submitted or approved.');
  }

  async transition(
    me: Identity,
    versionId: string,
    to: 'IN_REVIEW' | 'APPROVED' | 'DRAFT' | 'RETIRED',
    reason?: string,
  ) {
    await this.run(me, async (tx) => {
      const v = await tx
        .selectFrom('program_versions')
        .selectAll()
        .where('id', '=', versionId)
        .forUpdate()
        .executeTakeFirst();
      if (!v) throw notFound();
      const from = v.status;
      const legal: Record<string, string> = {
        IN_REVIEW: 'DRAFT',
        APPROVED: 'IN_REVIEW',
        DRAFT: 'IN_REVIEW',
        RETIRED: 'APPROVED',
      };
      if (legal[to] !== from) throw conflict('illegal_transition', `A ${from} version cannot move to ${to}.`);
      if (to === 'IN_REVIEW') {
        if (v.authored_by !== me.userId)
          throw new ApiError(403, 'author_only', 'Only the author can submit a version for review.');
        await this.requireValid(tx, v.program_id, v.content);
      }
      if (to === 'APPROVED') {
        if (v.authored_by === me.userId)
          throw new ApiError(
            403,
            'maker_checker',
            'The author cannot approve their own work: a second agronomist must approve it.',
          );
        await this.requireValid(tx, v.program_id, v.content); // re-checked: a referenced threat may have been retired
      }
      await tx
        .updateTable('program_versions')
        .set(to === 'APPROVED' ? { status: to, reviewed_by: me.userId } : { status: to })
        .where('id', '=', versionId)
        .execute();
    });
    if (reason) {
      await this.audit.record(me.userId, {
        action: 'program_version.returned',
        resource: `program_version:${versionId}`,
        result: 'allowed',
        meta: { reason },
      });
    }
    return this.getVersion(me, versionId);
  }

  /** Dry run for the authoring screen: no write. */
  async validateDraft(me: Identity, cropId: string, content: unknown) {
    return this.run(me, async (tx) => {
      const crop = await tx
        .selectFrom('crops')
        .select(['name', 'cycle_type'])
        .where('id', '=', cropId)
        .executeTakeFirst();
      if (!crop) throw notFound();
      const threats = await tx.selectFrom('threats').select('key').where('status', '=', 'APPROVED').execute();
      const products = await tx
        .selectFrom('products')
        .select('id')
        .where('status', '=', 'APPROVED')
        .execute();
      return validateProgram(content, {
        cropName: crop.name,
        cycleType: crop.cycle_type,
        approvedThreatKeys: new Set(threats.map((t) => t.key)),
        approvedProductIds: new Set(products.map((p) => p.id)),
      });
    });
  }

  /** Most specific program with an APPROVED version for crop/variety/region (spec §4.1 layer order). */
  async resolve(
    me: Identity,
    q: { crop_id: string; variety_id?: string | undefined; region?: string | undefined },
  ) {
    return this.run(me, async (tx) => {
      const candidates: {
        variety: string | null;
        region: string | null;
        layer: 'crop' | 'variety' | 'region' | 'variety+region';
      }[] = [
        ...(q.variety_id && q.region
          ? [{ variety: q.variety_id, region: q.region, layer: 'variety+region' as const }]
          : []),
        ...(q.region ? [{ variety: null, region: q.region, layer: 'region' as const }] : []),
        ...(q.variety_id ? [{ variety: q.variety_id, region: null, layer: 'variety' as const }] : []),
        { variety: null, region: null, layer: 'crop' as const },
      ];
      for (const c of candidates) {
        const hit = await tx
          .selectFrom('crop_programs as p')
          .innerJoin('program_versions as v', 'v.program_id', 'p.id')
          .select(['p.id as program_id', 'v.id as version_id', 'v.version_no'])
          .where('p.crop_id', '=', q.crop_id)
          .where((eb) =>
            c.variety === null ? eb('p.variety_id', 'is', null) : eb('p.variety_id', '=', c.variety),
          )
          .where((eb) => (c.region === null ? eb('p.region', 'is', null) : eb('p.region', '=', c.region)))
          .where('v.status', '=', 'APPROVED')
          .orderBy('v.version_no', 'desc')
          .limit(1)
          .executeTakeFirst();
        if (hit) return { ...hit, layer: c.layer };
      }
      throw notFound('No approved program exists for this crop.');
    });
  }
}
