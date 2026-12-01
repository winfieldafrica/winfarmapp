import { SetMetadata } from '@nestjs/common';
import type { api } from '@winfield/shared';

type FarmRole = api.FarmRole;
type WinfieldRole = api.WinfieldRole;

/**
 * Deny by default (addendum §E): every route must declare who may call it, or the guard refuses it.
 *  - public:        no sign-in (login, refresh, invitation acceptance, health, OpenAPI)
 *  - authenticated: any signed-in person
 *  - winfield:      listed Winfield roles
 *  - farm:          Winfield roles listed in `winfield`, plus members of the farm in the route's :farmId
 *                   (or the farm owning :blockId) whose farm role is in `farmRoles`
 * The database enforces the same rules independently through row-level security.
 */
export type AccessRule =
  | { kind: 'public' }
  | { kind: 'authenticated' }
  | { kind: 'winfield'; roles: WinfieldRole[] }
  | { kind: 'farm'; winfield: WinfieldRole[]; farmRoles: FarmRole[] };

export const ACCESS = 'winfield:access';
export const Access = (rule: AccessRule) => SetMetadata(ACCESS, rule);
export const Public = () => Access({ kind: 'public' });
export const Authenticated = () => Access({ kind: 'authenticated' });
export const WinfieldOnly = (...roles: WinfieldRole[]) => Access({ kind: 'winfield', roles });
export const FarmAccess = (farmRoles: FarmRole[], winfield: WinfieldRole[]) =>
  Access({ kind: 'farm', farmRoles, winfield });

/** Who is calling, freshly read from the database for this request only. */
export interface Identity {
  userId: string;
  kind: 'winfield' | 'farm';
  winfieldRole: WinfieldRole | null;
  memberships: { farm_id: string; farm_role: FarmRole }[];
  amr: string[];
}
