import { notFound } from '../lib/errors.js';

/** Load the caller's membership of `:orgId` into `req.membership`. Non-members get 404. */
export function createLoadMembership({ orgs }) {
  return function loadMembership(req, res, next) {
    const membership = orgs.findMembership(req.params.orgId, req.user.id);
    if (!membership) throw notFound('Organisation');
    req.membership = { orgId: membership.org_id, userId: membership.user_id, role: membership.role };
    next();
  };
}
