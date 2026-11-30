import { Router } from 'express';
import { hmacSha256, safeEqual } from '../../lib/crypto.js';
import { unauthorized } from '../../lib/errors.js';

/**
 * /payments: callbacks from the payment provider. The provider signs the raw
 * request body with the shared secret (hex HMAC-SHA256 in X-Signature).
 */
export function createPaymentsRoutes({ config, ordersService }) {
  const router = Router();

  router.post('/callback', (req, res) => {
    const signature = req.get('x-signature') || '';
    const expected = hmacSha256(config.paymentWebhookSecret, req.rawBody ?? '');
    if (!safeEqual(signature, expected)) throw unauthorized('Invalid signature');
    ordersService.handlePaymentEvent(req.body);
    res.status(204).end();
  });

  return router;
}
