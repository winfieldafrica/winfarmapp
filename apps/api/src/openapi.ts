import { api } from '@winfield/shared';
import { z } from 'zod';

/**
 * OpenAPI 3.1 document generated from the shared Zod contracts (addendum §E: OpenAPI is the source of truth,
 * generated from code). A test checks that this list and the routes Nest registers are exactly the same set.
 */
type Access = 'public' | 'authenticated' | string;
interface RouteDoc {
  method: 'get' | 'post' | 'put' | 'delete';
  path: string;
  summary: string;
  access: Access;
  body?: z.ZodType;
  response?: z.ZodType;
  status?: number;
}

export const ROUTES: RouteDoc[] = [
  { method: 'get', path: '/health', summary: 'Liveness', access: 'public' },
  { method: 'get', path: '/v1/openapi.json', summary: 'This document', access: 'public' },
  {
    method: 'post',
    path: '/v1/auth/login',
    summary: 'Sign in with email and password',
    access: 'public',
    body: api.loginRequest,
    response: api.loginResponse,
  },
  {
    method: 'post',
    path: '/v1/auth/mfa/verify',
    summary: 'Second step: TOTP code',
    access: 'public',
    body: api.mfaVerifyRequest,
    response: api.session,
  },
  {
    method: 'post',
    path: '/v1/auth/mfa/enroll/start',
    summary: 'Begin two-step sign-in setup',
    access: 'public (enroll token)',
    body: api.mfaEnrollStartRequest,
    response: api.mfaEnrollStartResponse,
  },
  {
    method: 'post',
    path: '/v1/auth/mfa/enroll/confirm',
    summary: 'Finish two-step sign-in setup',
    access: 'public (enroll token)',
    body: api.mfaEnrollConfirmRequest,
    response: api.session,
  },
  {
    method: 'post',
    path: '/v1/auth/refresh',
    summary: 'Rotate the refresh token',
    access: 'public',
    body: api.refreshRequest,
    response: api.session,
  },
  {
    method: 'post',
    path: '/v1/auth/logout',
    summary: 'End the session family',
    access: 'public',
    body: api.refreshRequest,
    status: 204,
  },
  { method: 'get', path: '/v1/me', summary: 'Who am I', access: 'authenticated', response: api.meResponse },
  {
    method: 'post',
    path: '/v1/invites/accept',
    summary: 'Accept a farm invitation (new account)',
    access: 'public',
    body: api.acceptInviteRequest,
    response: api.acceptInviteResponse,
  },
  {
    method: 'post',
    path: '/v1/invites/accept-existing',
    summary: 'Accept a farm invitation (signed in)',
    access: 'authenticated',
    body: api.acceptExistingInviteRequest,
    response: api.acceptInviteResponse,
  },
  {
    method: 'post',
    path: '/v1/staff-invites',
    summary: 'Invite Winfield staff',
    access: 'super_admin',
    body: api.createStaffInviteRequest,
    response: api.inviteCreated,
    status: 201,
  },
  {
    method: 'post',
    path: '/v1/staff-invites/accept',
    summary: 'Accept a staff invitation',
    access: 'public',
    body: api.acceptInviteRequest,
    response: api.acceptInviteResponse,
    status: 201,
  },
  {
    method: 'post',
    path: '/v1/farms',
    summary: 'Create a farm account',
    access: 'super_admin, operations',
    body: api.createFarmRequest,
    response: api.farm,
    status: 201,
  },
  {
    method: 'get',
    path: '/v1/farms',
    summary: 'Farms visible to me',
    access: 'authenticated',
    response: z.array(api.farm),
  },
  {
    method: 'get',
    path: '/v1/farms/{farmId}',
    summary: 'One farm',
    access: 'farm member, Winfield',
    response: api.farm,
  },
  {
    method: 'post',
    path: '/v1/farms/{farmId}/blocks',
    summary: 'Add a block',
    access: 'super_admin, operations',
    body: api.createBlockRequest,
    response: api.block,
    status: 201,
  },
  {
    method: 'get',
    path: '/v1/farms/{farmId}/blocks',
    summary: 'Blocks of a farm',
    access: 'farm member, Winfield',
    response: z.array(api.block),
  },
  {
    method: 'get',
    path: '/v1/farms/{farmId}/team',
    summary: 'Owner and managers',
    access: 'farm member, Winfield',
    response: z.array(api.teamMember),
  },
  {
    method: 'post',
    path: '/v1/farms/{farmId}/invites',
    summary: 'Invite an owner or manager',
    access: 'owner (managers only), super_admin, operations',
    body: api.createFarmInviteRequest,
    response: api.inviteCreated,
    status: 201,
  },
  {
    method: 'delete',
    path: '/v1/farms/{farmId}/members/{userId}',
    summary: 'Remove a member',
    access: 'owner (managers only), super_admin, operations',
    status: 204,
  },
  {
    method: 'put',
    path: '/v1/blocks/{blockId}/managers',
    summary: 'Set the managers of a block',
    access: 'owner, super_admin, operations',
    body: api.setBlockManagersRequest,
  },
  // Catalog and program authoring (M3). Reads: every Winfield role. Writes: agronomists. Farms: no access.
  {
    method: 'get',
    path: '/v1/catalog/crops',
    summary: 'Crops and varieties',
    access: 'Winfield',
    response: z.array(api.crop),
  },
  {
    method: 'post',
    path: '/v1/catalog/crops',
    summary: 'Add a crop (TEST-… names must be demo)',
    access: 'agronomist',
    body: api.createCropRequest,
    response: api.crop,
    status: 201,
  },
  {
    method: 'post',
    path: '/v1/catalog/crops/{cropId}/varieties',
    summary: 'Add a variety',
    access: 'agronomist',
    body: api.createVarietyRequest,
    status: 201,
  },
  {
    method: 'get',
    path: '/v1/catalog/threats',
    summary: 'Threat library',
    access: 'Winfield',
    response: z.array(api.libraryEntry),
  },
  {
    method: 'post',
    path: '/v1/catalog/threats',
    summary: 'Add a threat (UNVALIDATED)',
    access: 'agronomist',
    body: api.createThreatRequest,
    response: api.libraryEntry,
    status: 201,
  },
  {
    method: 'post',
    path: '/v1/catalog/threats/{entryId}/approve',
    summary: 'Approve a threat (second agronomist)',
    access: 'agronomist (not the author)',
    response: api.libraryEntry,
  },
  {
    method: 'post',
    path: '/v1/catalog/threats/{entryId}/retire',
    summary: 'Retire a threat',
    access: 'agronomist',
    response: api.libraryEntry,
  },
  {
    method: 'get',
    path: '/v1/catalog/products',
    summary: 'Product reference',
    access: 'Winfield',
    response: z.array(api.libraryEntry),
  },
  {
    method: 'post',
    path: '/v1/catalog/products',
    summary: 'Add a product (UNVALIDATED)',
    access: 'agronomist',
    body: api.createProductRequest,
    response: api.libraryEntry,
    status: 201,
  },
  {
    method: 'post',
    path: '/v1/catalog/products/{entryId}/approve',
    summary: 'Approve a product (second agronomist)',
    access: 'agronomist (not the author)',
    response: api.libraryEntry,
  },
  {
    method: 'post',
    path: '/v1/catalog/products/{entryId}/retire',
    summary: 'Retire a product',
    access: 'agronomist',
    response: api.libraryEntry,
  },
  {
    method: 'get',
    path: '/v1/catalog/programs',
    summary: 'Programs with their versions',
    access: 'Winfield',
    response: z.array(api.program),
  },
  {
    method: 'get',
    path: '/v1/catalog/programs/resolve',
    summary: 'Most specific approved program for crop/variety/region',
    access: 'Winfield',
    response: api.resolveResponse,
  },
  {
    method: 'post',
    path: '/v1/catalog/programs',
    summary: 'Create a program (crop default or override layer)',
    access: 'agronomist',
    body: api.createProgramRequest,
    response: api.program,
    status: 201,
  },
  {
    method: 'get',
    path: '/v1/catalog/programs/{programId}',
    summary: 'One program',
    access: 'Winfield',
    response: api.program,
  },
  {
    method: 'post',
    path: '/v1/catalog/programs/{programId}/versions',
    summary: 'New draft version: content, copy, or base + overrides',
    access: 'agronomist',
    body: api.createVersionRequest,
    response: api.programVersion,
    status: 201,
  },
  {
    method: 'get',
    path: '/v1/catalog/program-versions/{versionId}',
    summary: 'One version with its live validation result',
    access: 'Winfield',
    response: api.programVersion,
  },
  {
    method: 'put',
    path: '/v1/catalog/program-versions/{versionId}',
    summary: 'Edit a draft (author only; schema-checked)',
    access: 'agronomist (author)',
    body: api.updateVersionRequest,
    response: api.programVersion,
  },
  {
    method: 'post',
    path: '/v1/catalog/program-versions/{versionId}/submit',
    summary: 'Submit for review (author; full validation)',
    access: 'agronomist (author)',
    response: api.programVersion,
  },
  {
    method: 'post',
    path: '/v1/catalog/program-versions/{versionId}/approve',
    summary: 'Approve (a different agronomist; full validation)',
    access: 'agronomist (not the author)',
    response: api.programVersion,
  },
  {
    method: 'post',
    path: '/v1/catalog/program-versions/{versionId}/return',
    summary: 'Send back to draft with a reason',
    access: 'agronomist',
    body: api.returnVersionRequest,
    response: api.programVersion,
  },
  {
    method: 'post',
    path: '/v1/catalog/program-versions/{versionId}/retire',
    summary: 'Retire an approved version',
    access: 'agronomist',
    response: api.programVersion,
  },
  {
    method: 'post',
    path: '/v1/catalog/program-versions/validate',
    summary: 'Dry-run validation (no write)',
    access: 'Winfield',
    body: api.validateRequest,
    response: api.validationResult,
  },
];

const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' });

export function buildOpenApi(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of ROUTES) {
    const params = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    }));
    const ok = String(r.status ?? 200);
    const path = (paths[r.path] ??= {});
    path[r.method] = {
      summary: r.summary,
      'x-access': r.access,
      ...(r.access.startsWith('public') ? { security: [] } : {}),
      ...(params.length ? { parameters: params } : {}),
      ...(r.body
        ? { requestBody: { required: true, content: { 'application/json': { schema: schema(r.body) } } } }
        : {}),
      responses: {
        [ok]: r.response
          ? { description: 'OK', content: { 'application/json': { schema: schema(r.response) } } }
          : { description: 'OK' },
        default: { description: 'Error', content: { 'application/json': { schema: schema(api.errorBody) } } },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Winfield Farmer App API', version: '1' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    security: [{ bearer: [] }],
    paths,
  };
}
