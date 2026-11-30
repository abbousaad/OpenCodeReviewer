import { badRequest, notFound } from '../../lib/errors.js';
import { onlyKeys } from '../../lib/validate.js';
import { publicUser } from '../auth/auth.service.js';

export function createAdminService({ users }) {
  return {
    listUsers: () => users.listUsers().map(publicUser),

    updateUser(userId, body) {
      onlyKeys(body, ['isPlatformAdmin', 'emailVerified']);
      for (const [key, value] of Object.entries(body)) {
        if (typeof value !== 'boolean') throw badRequest(`${key} must be true or false`);
      }
      if (!users.findUserById(userId)) throw notFound('User');
      return publicUser(users.updateUser(userId, body));
    },
  };
}
