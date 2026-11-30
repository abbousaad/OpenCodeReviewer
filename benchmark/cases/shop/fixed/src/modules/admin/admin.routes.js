import { Router } from 'express';

/** /admin: platform administration. */
export function createAdminRoutes({ adminService }) {
  const router = Router();

  router.get('/users', (req, res) => {
    res.json({ users: adminService.listUsers() });
  });

  router.patch('/users/:userId', (req, res) => {
    res.json({ user: adminService.updateUser(req.params.userId, req.body) });
  });

  return router;
}
