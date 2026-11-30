import { unauthorized } from '../lib/errors.js';

/** Require a valid access token and load the user into `req.user`. */
export function createAuthenticate({ tokens, users }) {
  return function authenticate(req, res, next) {
    const match = /^Bearer (\S+)$/.exec(req.get('authorization') || '');
    if (!match) throw unauthorized();
    const payload = tokens.verifyAccess(match[1]);
    const user = users.findUserById(payload.sub);
    if (!user) throw unauthorized();
    req.user = { id: user.id, email: user.email, isPlatformAdmin: user.is_platform_admin === 1 };
    next();
  };
}
