import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { login, logout, session, updateMyProfile, changeMyPassword, logoutOtherDevices, markTourSeen, appTicket, appOpen, renewDevice, myDevices, signOutMyDevice, visitEnter, visitLeave, noticesOn, noticesOff, myNotices, chooseNotice } from '../controllers/auth.controller';
import { authenticate } from '../middleware/auth.middleware';
import { cookieCheckOptions } from '../lib/cookies';
import { chooseNewPassword, forgotPassword } from '../controllers/password-reset.controller';

const router = Router();

router.post('/login', login);
router.post('/logout', logout);
// Forgot password, asked on www.scaleezy.com (services/password-reset). Counted per address here (a whole shop may share one),
// and per email in the service.
const resetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX) > 0 ? 2000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many attempts just now. Please wait an hour, or ask your shop owner for a new password.' }
});
router.post('/forgot-password', resetLimiter, forgotPassword);
router.post('/reset-password', resetLimiter, chooseNewPassword);
// Asked twice before signing in: the first answer sets a cookie, the second says whether the browser sent it back. Private
// windows and Brave do not when we are another site, and then the app uses its own address (frontend lib/road.ts).
router.get('/cookie-check', (req, res) => {
  res.cookie('cookie_check', '1', cookieCheckOptions);
  res.json({ success: true, kept: req.cookies?.cookie_check === '1' });
});
router.get('/session', authenticate, session);
// One sign-in for Inventory and CRM (PLAN-one-login.md): a ticket to open another app, and opening Inventory with one.
router.post('/ticket', authenticate, appTicket);
router.post('/open', appOpen);
// ScaleEzy support in a client's shop, from Super Admin (services/super-admin).
router.post('/visit/enter', visitEnter);
router.post('/visit/leave', authenticate, visitLeave);
// The phone app (services/app-devices): signing in is /login with `device`; this keeps it signed in. No login is asked: the
// access token has usually run out by now, and the renewal token is the proof.
router.post('/device/renew', renewDevice);
router.get('/devices', authenticate, myDevices);
router.delete('/devices/:id', authenticate, signOutMyDevice);
// Notices on this phone (services/phone-notices): the app hands over its push token; and what the person wants to hear about.
router.put('/device/notices', authenticate, noticesOn);
router.delete('/device/notices', authenticate, noticesOff);
router.get('/me/notices', authenticate, myNotices);
router.patch('/me/notices', authenticate, chooseNotice);
router.patch('/me', authenticate, updateMyProfile);
// The short tour of the app is shown once; this is the person saying they have had it.
router.post('/tour-seen', authenticate, markTourSeen);
// The only self-service password change in the product -- a Super Admin has nobody above them
// to reset theirs. Everyone else's is set for them and stays permanent.
router.post('/me/password', authenticate, changeMyPassword);
router.post('/me/sign-out-other-devices', authenticate, logoutOtherDevices);

export default router;
