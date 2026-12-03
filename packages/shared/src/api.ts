/**
 * API contracts (addendum §E). The API validates every input with these schemas, and the OpenAPI document is
 * generated from them, so clients and server cannot drift apart.
 */
import { z } from 'zod';

export const uuid = z.uuid();
export const email = z
  .email()
  .max(254)
  .transform((s) => s.trim().toLowerCase());

/** Addendum §G.1: minimum length 12 (applied to every account, the safer option), no composition rules. */
export const password = z
  .string()
  .min(12, 'Use at least 12 characters')
  .max(128, 'Use at most 128 characters');
export const totpCode = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code');
export const displayName = z.string().trim().min(1).max(120);

export const winfieldRole = z.enum(['super_admin', 'agronomist', 'operations', 'analyst', 'field_officer']);
export const farmRole = z.enum(['owner', 'manager']);
export type WinfieldRole = z.infer<typeof winfieldRole>;
export type FarmRole = z.infer<typeof farmRole>;

export const errorBody = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
  request_id: z.string(),
});
export type ErrorBody = z.infer<typeof errorBody>;

// ───────── Auth ─────────
export const loginRequest = z.object({ email, password: z.string().min(1).max(128) });
export const session = z.object({
  status: z.literal('ok'),
  access_token: z.string(),
  refresh_token: z.string(),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int(),
});
export const loginResponse = z.discriminatedUnion('status', [
  session,
  z.object({ status: z.literal('mfa_required'), mfa_token: z.string() }),
  z.object({ status: z.literal('mfa_enrollment_required'), enroll_token: z.string() }),
]);
export const mfaVerifyRequest = z.object({ mfa_token: z.string().min(1), code: totpCode });
export const mfaEnrollStartRequest = z.object({ enroll_token: z.string().min(1) });
export const mfaEnrollStartResponse = z.object({ otpauth_uri: z.string(), secret: z.string() });
export const mfaEnrollConfirmRequest = z.object({ enroll_token: z.string().min(1), code: totpCode });
export const refreshRequest = z.object({ refresh_token: z.string().min(1).max(200) });
export type Session = z.infer<typeof session>;
export type LoginResponse = z.infer<typeof loginResponse>;

// ───────── Invitations ─────────
export const inviteToken = z.string().min(20).max(200);
export const acceptInviteRequest = z.object({ token: inviteToken, display_name: displayName, password });
export const acceptExistingInviteRequest = z.object({ token: inviteToken });
export const acceptInviteResponse = z.object({ user_id: uuid });
export const createFarmInviteRequest = z.object({ email, farm_role: farmRole });
export const createStaffInviteRequest = z.object({ email, winfield_role: winfieldRole });
export const inviteCreated = z.object({ id: uuid, email: z.string(), expires_at: z.string() });

// ───────── Me ─────────
export const meResponse = z.object({
  id: uuid,
  email: z.string(),
  display_name: z.string(),
  kind: z.enum(['winfield', 'farm']),
  winfield_role: winfieldRole.nullable(),
  locale: z.string(),
  memberships: z.array(z.object({ farm_id: uuid, farm_role: farmRole })),
  mfa_required: z.boolean(),
});

// ───────── Farms, blocks, team ─────────
/** An IANA time zone name such as Africa/Nairobi (checked against the runtime's time-zone database). */
export const timeZone = z
  .string()
  .max(64)
  .regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/, 'an IANA time zone name such as Africa/Nairobi')
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'an IANA time zone name such as Africa/Nairobi');
export const createFarmRequest = z.object({
  name: z.string().trim().min(1).max(200),
  country: z.string().regex(/^[A-Z]{2}$/, 'ISO 3166-1 alpha-2 country code'),
  region: z.string().trim().max(200).optional(),
  timezone: timeZone,
});
export const farm = z.object({
  id: uuid,
  name: z.string(),
  country: z.string(),
  region: z.string().nullable(),
  timezone: z.string(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'CLOSED']),
  created_at: z.string(),
});
/** GeoJSON Polygon, [longitude, latitude] (WGS84). Fully validated, and its area computed, by @winfield/shared/geo. */
export const boundary = z.object({
  type: z.literal('Polygon'),
  coordinates: z.array(z.array(z.array(z.number()))),
});
export const createBlockRequest = z.object({
  name: z.string().trim().min(1).max(200),
  /** Not allowed together with a boundary: the area is then computed from the boundary. */
  area_ha: z.number().positive().max(100000).optional(),
  region: z.string().trim().max(200).optional(),
  boundary: boundary.optional(),
});
export const setBlockBoundaryRequest = z.object({ boundary });
export const block = z.object({
  id: uuid,
  farm_id: uuid,
  name: z.string(),
  area_ha: z.string().nullable(),
  region: z.string().nullable(),
  boundary: boundary.nullable(),
  created_at: z.string(),
});

// ───────── System settings (super admin; every change is audited by the database) ─────────
export const settingKeyParam = z.object({ key: z.string().regex(/^[a-z][a-z0-9_]{1,62}$/) });
export const setSettingRequest = z.object({
  value: z.union([z.boolean(), z.number(), z.string().max(200)]),
  reason: z.string().trim().min(10).max(2000),
});
export const setting = z.object({ key: z.string(), value: z.unknown(), updated_at: z.string() });
export const teamMember = z.object({
  user_id: uuid,
  display_name: z.string(),
  farm_role: farmRole,
  block_ids: z.array(uuid),
});
export const setBlockManagersRequest = z.object({ user_ids: z.array(uuid).max(200) });

export const farmIdParam = z.object({ farmId: uuid });
export const blockIdParam = z.object({ blockId: uuid });
export const memberParam = z.object({ farmId: uuid, userId: uuid });

// ───────── Catalog and program authoring (M3) ─────────
export const cycleType = z.enum(['SHORT_CYCLE', 'CONTINUOUS_HARVEST', 'PERENNIAL']);
export const catalogStatus = z.enum(['UNVALIDATED', 'APPROVED', 'RETIRED']);
export const versionStatus = z.enum(['DRAFT', 'IN_REVIEW', 'APPROVED', 'RETIRED']);

export const createCropRequest = z.object({
  name: z.string().trim().min(1).max(200),
  cycle_type: cycleType,
  is_demo: z.boolean().default(false),
});
export const createVarietyRequest = z.object({ name: z.string().trim().min(1).max(200) });
export const crop = z.object({
  id: uuid,
  name: z.string(),
  cycle_type: cycleType,
  is_demo: z.boolean(),
  is_active: z.boolean(),
  varieties: z.array(z.object({ id: uuid, name: z.string() })),
});

const libraryContent = z.record(z.string(), z.unknown());
export const createThreatRequest = z.object({
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/),
  name: z.string().trim().min(1).max(200),
  kind: z.enum(['pest', 'disease', 'disorder']),
  content: libraryContent,
});
export const createProductRequest = z.object({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(['fertiliser', 'crop_protection', 'other']),
  content: libraryContent,
});
export const libraryEntry = z.object({
  id: uuid,
  name: z.string(),
  kind: z.string(),
  status: catalogStatus,
  content: z.unknown(),
  created_by: uuid.nullable(),
  approved_by: uuid.nullable(),
  key: z.string().optional(),
});

export const createProgramRequest = z.object({
  crop_id: uuid,
  variety_id: uuid.optional(),
  region: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(200),
  base_program_id: uuid.optional(),
});
/** Exactly one way to start a version: full content, a copy of an existing version, or an override layer. */
export const createVersionRequest = z.union([
  z.object({ content: z.unknown() }).strict(),
  z.object({ from_version_id: uuid }).strict(),
  z.object({ base_version_id: uuid, overrides: z.record(z.string(), z.unknown()) }).strict(),
]);
export const updateVersionRequest = z.union([
  z.object({ content: z.unknown() }).strict(),
  z.object({ overrides: z.record(z.string(), z.unknown()), base_version_id: uuid.optional() }).strict(),
]);
export const returnVersionRequest = z.object({ reason: z.string().trim().min(10).max(2000) });
export const validateRequest = z.object({ crop_id: uuid, content: z.unknown() });
export const issue = z.object({ path: z.string(), message: z.string() });
export const validationResult = z.object({ ok: z.boolean(), issues: z.array(issue) });
export const programVersion = z.object({
  id: uuid,
  program_id: uuid,
  version_no: z.number().int(),
  status: versionStatus,
  authored_by: uuid,
  reviewed_by: uuid.nullable(),
  published_at: z.string().nullable(),
  base_version_id: uuid.nullable(),
  overrides: z.unknown().nullable(),
  content: z.unknown(),
  validation: validationResult,
});
export const program = z.object({
  id: uuid,
  crop_id: uuid,
  variety_id: uuid.nullable(),
  region: z.string().nullable(),
  name: z.string(),
  base_program_id: uuid.nullable(),
  versions: z.array(z.object({ id: uuid, version_no: z.number().int(), status: versionStatus })),
});
export const resolveQuery = z.object({
  crop_id: uuid,
  variety_id: uuid.optional(),
  region: z.string().min(1).max(100).optional(),
});
export const resolveResponse = z.object({
  program_id: uuid,
  version_id: uuid,
  version_no: z.number().int(),
  layer: z.enum(['crop', 'variety', 'region', 'variety+region']),
});

export const cropIdParam = z.object({ cropId: uuid });
export const programIdParam = z.object({ programId: uuid });
export const versionIdParam = z.object({ versionId: uuid });
export const entryIdParam = z.object({ entryId: uuid });
export type ProgramCreate = z.infer<typeof createProgramRequest>;

// ───────── Supply, cycles, activation, entitlement (M4) ─────────
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
export const createSupplyBatchRequest = z.object({
  block_id: uuid,
  crop_id: uuid,
  variety_id: uuid.optional(),
  nursery_lot_code: z.string().trim().min(1).max(100),
  quantity: z.number().int().positive().max(100_000_000),
  plant_spec: z.record(z.string(), z.unknown()).optional(),
  supply_date: isoDate,
  delivery_note_ref: z.string().trim().max(200).optional(),
});
export const createCycleRequest = z.object({ supply_batch_id: uuid, program_version_id: uuid.optional() });
export const cycleOverrideRequest = z.object({
  overrides: z.record(z.string(), z.unknown()),
  reason: z.string().trim().min(10).max(2000),
});
export const reasonRequest = z.object({ reason: z.string().trim().min(5).max(2000) });
export const receiptRequest = z.object({
  client_event_id: uuid,
  occurred_at: z.iso.datetime(),
  quantity_received: z.number().int().min(0).max(100_000_000),
  condition: z.string().trim().max(2000).optional(),
  planting_date: isoDate,
});
export const cycleIdParam = z.object({ cycleId: uuid });
export const cycleStatus = z.enum([
  'DRAFT',
  'PENDING_ACTIVATION',
  'ACTIVE',
  'SUSPENDED',
  'COMPLETED',
  'TERMINATED',
  'CLOSED',
]);
export const cycle = z.object({
  id: uuid,
  farm_id: uuid,
  block_id: uuid,
  supply_batch_id: uuid,
  program_version_id: uuid,
  cycle_type: z.string(),
  status: cycleStatus,
  clock_start_date: z.string().nullable(),
  planting_date_confirmed: z.string().nullable(),
  clock_anchor: z.enum(['planting_date', 'supply_date']).nullable(),
  projected_end_date: z.string().nullable(),
  requested_by: uuid.nullable(),
  approved_by: uuid.nullable(),
  status_reason: z.string().nullable(),
  override_version: z.number().int().nullable(),
  history: z.array(
    z.object({
      status: cycleStatus,
      changed_at: z.string(),
      changed_by: uuid.nullable(),
      reason: z.string().nullable(),
    }),
  ),
});
export const entitlementResponse = z.object({
  token: z.string(),
  expires_at: z.string(),
  cycles: z.array(z.object({ cycle_id: uuid, farm_id: uuid, block_id: uuid })),
});
export const stepFlag = z.object({
  step_key: z.string(),
  kind: z.string(),
  title: z.string(),
  earliest_at: z.string(),
  due_at: z.string(),
  latest_at: z.string(),
  reason: z.string(),
  generated_at: z.string(),
});
export type SupplyBatchCreate = z.infer<typeof createSupplyBatchRequest>;
export type ReceiptRequest = z.infer<typeof receiptRequest>;
