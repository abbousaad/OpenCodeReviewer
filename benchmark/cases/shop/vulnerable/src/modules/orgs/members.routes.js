import { Router } from 'express';
import { requirePermission } from '../../middleware/permissions.js';

/** /orgs/:orgId/members */
export function createMembersRoutes({ orgsService }) {
  const router = Router({ mergeParams: true });

  router.get('/', (req, res) => {
    res.json({ members: orgsService.listMembers(req.membership) });
  });

  router.post('/', requirePermission('members.manage'), (req, res) => {
    res.status(201).json({ member: orgsService.addMember(req.membership, req.body) });
  });

  router.patch('/:userId/role', requirePermission('roles.change'), (req, res) => {
    res.json({ member: orgsService.changeRole(req.membership, req.params.userId, req.body) });
  });

  router.delete('/:userId', requirePermission('members.manage'), (req, res) => {
    orgsService.removeMember(req.membership, req.params.userId);
    res.status(204).end();
  });

  return router;
}
