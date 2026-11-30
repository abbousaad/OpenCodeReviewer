import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { unauthorized } from '../../lib/errors.js';

const ALGORITHM = 'HS256';

export function createTokenService({ config, users }) {
  const sign = (payload, expiresIn) => jwt.sign(payload, config.jwtSecret, { algorithm: ALGORITHM, expiresIn });
  const verify = (token) => jwt.verify(token, config.jwtSecret, { algorithms: [ALGORITHM] });

  function issue(userId) {
    const jti = randomUUID();
    const refreshToken = sign({ sub: userId, typ: 'refresh', jti }, config.refreshTokenTtl);
    users.storeRefreshToken({ jti, userId, expiresAt: jwt.decode(refreshToken).exp });
    return { accessToken: sign({ sub: userId, typ: 'access' }, config.accessTokenTtl), refreshToken };
  }

  function verifyRefresh(token) {
    const payload = verify(token);
    if (payload.typ !== 'refresh') throw unauthorized('Invalid or expired token');
    const stored = users.findRefreshToken(payload.jti);
    if (!stored || stored.revoked) throw unauthorized('Invalid or expired token');
    return payload;
  }

  return {
    issue,
    verifyAccess(token) {
      const payload = verify(token);
      if (payload.typ !== 'access') throw unauthorized('Invalid or expired token');
      return payload;
    },
    /** Exchange a refresh token for a new pair; the old refresh token stops working. */
    rotate(token) {
      const payload = verifyRefresh(token);
      users.revokeRefreshToken(payload.jti);
      return issue(payload.sub);
    },
    revoke(token) {
      const payload = verifyRefresh(token);
      users.revokeRefreshToken(payload.jti);
    },
  };
}
