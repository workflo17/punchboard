// What each kind of caller is allowed to do.
//
// Kept as pure data with no database and no request object anywhere near it,
// so the permission rules can be read in one screen and tested exhaustively.
// The database still enforces which *org* you can touch; this file only
// decides what you may do inside your own.

export type Role = 'owner' | 'crew' | 'client';

export const ACTIONS = [
  'job:read',
  'job:create',
  'job:update',
  'job:phase',
  'job:delete',
  'item:read',
  'item:create',
  'item:update',
  'item:delete',
  'member:read',
  'member:invite',
  'member:remove',
  'share:create',
  'share:revoke',
  'org:rename',
] as const;

export type Action = (typeof ACTIONS)[number];

const OWNER: readonly Action[] = ACTIONS;

const CREW: readonly Action[] = [
  'job:read',
  'job:phase',
  'item:read',
  'item:create',
  'item:update',
  'item:delete',
  'member:read',
];

// A client holds a link, not an account. Read the board, read the list, and
// that is the entire surface.
const CLIENT: readonly Action[] = ['job:read', 'item:read'];

const GRANTS: Record<Role, readonly Action[]> = {
  owner: OWNER,
  crew: CREW,
  client: CLIENT,
};

export function can(role: Role, action: Action): boolean {
  return GRANTS[role]?.includes(action) ?? false;
}

export function grantsFor(role: Role): readonly Action[] {
  return GRANTS[role] ?? [];
}

export class Forbidden extends Error {
  readonly statusCode = 403;
  constructor(role: Role, action: Action) {
    super(`a ${role} cannot ${action.replace(':', ' ')}`);
    this.name = 'Forbidden';
  }
}

export function require_(role: Role, action: Action): void {
  if (!can(role, action)) throw new Forbidden(role, action);
}
