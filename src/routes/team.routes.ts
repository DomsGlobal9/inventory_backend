import { Router } from 'express';
import { requirePermission } from '../middleware/permission.middleware';
import {
  listMembers, listRoles, listActivity, listSecurityEvents, inviteMember, updateMemberRole, setMemberStatus, setMemberStores,
  viewMemberPassword,
  resendMemberCredentials,
  sendMemberCredentialsWhatsApp, setMemberPassword, listMemberDevices, signOutMemberDevice
} from '../controllers/team.controller';

const router = Router();
// Team management is gated by `admin:users` -- granted to SUPER_ADMIN (via wildcard) and
// ADMIN. A per-target hierarchy guard inside team.service.ts additionally blocks ADMIN from
// managing a SUPER_ADMIN's role/status/password -- Super Admin outranks Admin.
router.use(requirePermission('admin:users'));

router.get('/members', listMembers);
router.get('/roles', listRoles);
router.get('/activity', listActivity);
router.get('/security-log', listSecurityEvents);
router.post('/members', inviteMember);
router.patch('/members/:id/role', updateMemberRole);
router.patch('/members/:id/status', setMemberStatus);
router.patch('/members/:id/stores', setMemberStores);
// POST (not GET) deliberately -- viewing a password is a meaningful, auditable action, and
// only mutation methods flow through auditLogger's activity feed.
//
// Its own permission, never implied by admin:users. Listing the team and reading a
// colleague's password in plain text were the same key, and they are not the same authority:
// one is a manager's daily job, the other is the most sensitive thing this module can do.
router.post('/members/:id/password/view', requirePermission('team:view_password'), viewMemberPassword);
// Sends the EXISTING login again -- the alternative when a message goes missing is changing
// the password, which breaks it for anyone already using it to solve a delivery problem.
router.post('/members/:id/credentials/resend', resendMemberCredentials);
router.post('/members/:id/credentials/whatsapp', sendMemberCredentialsWhatsApp);
router.post('/members/:id/password', setMemberPassword);
// Phones and tablets this person is signed in on with the app; one can be signed out alone (a lost phone).
router.get('/members/:id/devices', listMemberDevices);
router.delete('/members/:id/devices/:deviceId', signOutMemberDevice);

export default router;
