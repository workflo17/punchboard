import { describe, it, expect } from 'vitest';
import { can, grantsFor, require_, Forbidden, ACTIONS, type Role, type Action } from '../src/rbac.ts';

const ROLES: Role[] = ['owner', 'crew', 'client'];

describe('the permission matrix', () => {
  it('gives an owner every action', () => {
    for (const a of ACTIONS) expect(can('owner', a), a).toBe(true);
  });

  it('lets crew work the list but not run the company', () => {
    const allowed: Action[] = ['job:read', 'job:phase', 'item:read', 'item:create', 'item:update', 'item:delete'];
    for (const a of allowed) expect(can('crew', a), a).toBe(true);

    const denied: Action[] = ['job:create', 'job:delete', 'member:invite', 'member:remove', 'share:create', 'org:rename'];
    for (const a of denied) expect(can('crew', a), a).toBe(false);
  });

  it('gives a client reading and nothing else', () => {
    expect(grantsFor('client')).toEqual(['job:read', 'item:read']);
    for (const a of ACTIONS) {
      if (a === 'job:read' || a === 'item:read') continue;
      expect(can('client', a), a).toBe(false);
    }
  });

  it('never lets a lower role do something a higher one cannot', () => {
    for (const a of ACTIONS) {
      if (can('client', a)) expect(can('crew', a), `crew should also allow ${a}`).toBe(true);
      if (can('crew', a)) expect(can('owner', a), `owner should also allow ${a}`).toBe(true);
    }
  });

  it('denies anything not in the list, including a made-up role', () => {
    expect(can('auditor' as Role, 'job:read')).toBe(false);
    expect(can('owner', 'job:nuke' as Action)).toBe(false);
  });

  it('has no role that can do nothing at all', () => {
    for (const r of ROLES) expect(grantsFor(r).length, r).toBeGreaterThan(0);
  });

  it('throws a 403 with a readable message', () => {
    expect(() => require_('crew', 'job:delete')).toThrow(Forbidden);
    try {
      require_('client', 'item:create');
    } catch (err) {
      expect((err as Forbidden).statusCode).toBe(403);
      expect((err as Error).message).toBe('a client cannot item create');
    }
  });

  it('does not throw when the action is allowed', () => {
    expect(() => require_('crew', 'item:create')).not.toThrow();
  });
});
