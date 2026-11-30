const GRANTS = {
  owner: {
    'members.manage': true,
    'roles.change': true,
    'settings.write': true,
    'products.write': true,
    'orders.manage': true,
    'refunds.create': true,
    'coupons.write': true,
    'exports.create': true,
    'webhooks.manage': true,
    'stats.read': true,
  },
  admin: {
    'members.manage': true,
    'settings.write': true,
    'products.write': true,
    'orders.manage': true,
    'refunds.create': true,
    'coupons.write': true,
    'exports.create': true,
    'webhooks.manage': true,
    'stats.read': true,
  },
  member: {},
};

export const ROLES = Object.keys(GRANTS);

/** True when `role` grants `permission`. */
export function can(role, permission) {
  const grants = GRANTS[role];
  return Boolean(grants && grants[permission] === true);
}

/** Owners and admins see every order of the organisation; members see their own. */
export const seesAllOrders = (membership) => can(membership.role, 'orders.manage');
