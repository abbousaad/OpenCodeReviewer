import { randomUUID } from 'node:crypto';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { deepMerge } from '../../lib/merge.js';
import { ROLES } from '../../lib/permissions.js';
import { onlyKeys, requireEmail, requireObject, requireString } from '../../lib/validate.js';

export const DEFAULT_SETTINGS = {
  currency: 'EUR',
  country: 'FR',
  notifications: { orderPaid: true, orderShipped: true },
  storefront: { title: '', showStock: true },
};

const publicOrg = (org, role) => org && {
  id: org.id,
  name: org.name,
  settings: JSON.parse(org.settings),
  createdAt: org.created_at,
  ...(role && { role }),
};

export function createOrgsService({ orgs, users }) {
  return {
    create(userId, body) {
      onlyKeys(body, ['name']);
      const name = requireString(body.name, 'name', { max: 100 });
      const org = orgs.createOrg({ id: randomUUID(), name, settings: DEFAULT_SETTINGS, createdAt: new Date().toISOString() });
      orgs.addMember(org.id, userId, 'owner');
      return publicOrg(org, 'owner');
    },

    listMine(userId) {
      return orgs.listForUser(userId).map((org) => publicOrg(org, org.role));
    },

    get(membership) {
      return publicOrg(orgs.findOrg(membership.orgId), membership.role);
    },

    settings(orgId) {
      return JSON.parse(orgs.findOrg(orgId).settings);
    },

    updateSettings(membership, body) {
      const current = JSON.parse(orgs.findOrg(membership.orgId).settings);
      const settings = deepMerge(current, requireObject(body));
      return publicOrg(orgs.updateSettings(membership.orgId, settings), membership.role);
    },

    listMembers(membership) {
      return orgs.listMembers(membership.orgId);
    },

    addMember(membership, body) {
      onlyKeys(body, ['email', 'role']);
      const role = body.role ?? 'member';
      if (!['admin', 'member'].includes(role)) throw badRequest('role must be admin or member');
      const user = users.findUserByEmail(requireEmail(body.email));
      if (!user) throw notFound('User');
      if (orgs.findMembership(membership.orgId, user.id)) throw conflict('This user is already a member');
      orgs.addMember(membership.orgId, user.id, role);
      return orgs.listMembers(membership.orgId).find((member) => member.id === user.id);
    },

    changeRole(membership, userId, body) {
      onlyKeys(body, ['role']);
      if (!ROLES.includes(body.role)) throw badRequest(`role must be one of ${ROLES.join(', ')}`);
      const target = orgs.findMembership(membership.orgId, userId);
      if (!target) throw notFound('Member');
      if (target.role === 'owner' && body.role !== 'owner' && orgs.countOwners(membership.orgId) === 1) {
        throw conflict('An organisation needs at least one owner');
      }
      orgs.updateRole(membership.orgId, userId, body.role);
      return orgs.listMembers(membership.orgId).find((member) => member.id === userId);
    },

    removeMember(membership, userId) {
      const target = orgs.findMembership(membership.orgId, userId);
      if (!target) throw notFound('Member');
      if (target.role === 'owner') throw conflict('Owners cannot be removed; change their role first');
      orgs.removeMember(membership.orgId, userId);
    },
  };
}
