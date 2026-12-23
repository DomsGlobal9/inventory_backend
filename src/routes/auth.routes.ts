import { Router } from 'express';
import { login, logout, session, updateMyProfile, changeMyPassword, logoutOtherDevices, markTourSeen, appTicket, appOpen } from '../controllers/auth.controller';
import { authenticate } from '../middleware/auth.middleware';

const router = Router();

router.post('/login', login);
router.post('/logout', logout);
router.get('/session', authenticate, session);
// One sign-in for Inventory and CRM (PLAN-one-login.md): a ticket to open another app, and opening Inventory with one.
router.post('/ticket', authenticate, appTicket);
router.post('/open', appOpen);
router.patch('/me', authenticate, updateMyProfile);
// The short tour of the app is shown once; this is the person saying they have had it.
router.post('/tour-seen', authenticate, markTourSeen);
// The only self-service password change in the product -- a Super Admin has nobody above them
// to reset theirs. Everyone else's is set for them and stays permanent.
router.post('/me/password', authenticate, changeMyPassword);
router.post('/me/sign-out-other-devices', authenticate, logoutOtherDevices);

export default router;
