import { forbidden } from '../lib/errors.js';
import { can } from '../lib/permissions.js';

/** Require the caller's role in the current organisation to grant `permission`. */
export const requirePermission = (permission) => (req, res, next) => {
  if (!can(req.membership.role, permission)) throw forbidden();
  next();
};

export function requirePlatformAdmin(req, res, next) {
  if (!req.user?.isPlatformAdmin) throw forbidden();
  next();
}
