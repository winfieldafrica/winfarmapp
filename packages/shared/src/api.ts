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
export const createFarmRequest = z.object({
  name: z.string().trim().min(1).max(200),
  country: z.string().regex(/^[A-Z]{2}$/, 'ISO 3166-1 alpha-2 country code'),
  region: z.string().trim().max(200).optional(),
});
export const farm = z.object({
  id: uuid,
  name: z.string(),
  country: z.string(),
  region: z.string().nullable(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'CLOSED']),
  created_at: z.string(),
});
export const createBlockRequest = z.object({
  name: z.string().trim().min(1).max(200),
  area_ha: z.number().positive().max(100000).optional(),
  region: z.string().trim().max(200).optional(),
});
export const block = z.object({
  id: uuid,
  farm_id: uuid,
  name: z.string(),
  area_ha: z.string().nullable(),
  region: z.string().nullable(),
  created_at: z.string(),
});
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
