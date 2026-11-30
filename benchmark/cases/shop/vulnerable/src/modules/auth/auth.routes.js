import { Router } from 'express';

export function createAuthRoutes({ auth, tokens, authenticate }) {
  const router = Router();

  router.post('/signup', (req, res) => {
    res.status(201).json(auth.signup(req.body));
  });

  router.post('/login', (req, res) => {
    res.json(auth.login(req.body));
  });

  router.post('/refresh', (req, res) => {
    res.json(tokens.rotate(String(req.body?.refreshToken ?? '')));
  });

  router.post('/logout', (req, res) => {
    tokens.revoke(String(req.body?.refreshToken ?? ''));
    res.status(204).end();
  });

  router.post('/password-reset', (req, res) => {
    auth.requestPasswordReset(req.body);
    res.status(202).json({ message: 'If the email is registered, a reset link is on its way.' });
  });

  router.post('/password-reset/confirm', (req, res) => {
    auth.confirmPasswordReset(req.body);
    res.status(204).end();
  });

  router.get('/me', authenticate, (req, res) => {
    res.json({ user: auth.me(req.user.id) });
  });

  router.patch('/me', authenticate, (req, res) => {
    res.json({ user: auth.updateProfile(req.user.id, req.body) });
  });

  router.patch('/me/email', authenticate, (req, res) => {
    res.json({ user: auth.changeEmail(req.user.id, req.body) });
  });

  return router;
}
