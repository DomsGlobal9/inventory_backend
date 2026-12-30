import { Request, Response } from 'express';
import { peopleWithEmail, resetPassword, sendResetLinks } from '../services/password-reset';
import { respondWithError } from '../utils/respondWithError';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Says so when the email has no login (the owner's choice, 30 Dec 2026): a mistyped address is worse for a shop than a stranger
 * learning who has one. The limit in auth.routes.ts keeps long lists out. The email goes after the answer: it can take 20 s.
 */
export const forgotPassword = async (req: Request, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  if (email.length > 254 || !EMAIL.test(email)) {
    return res.status(400).json({ success: false, message: 'Check your email address. It should look like name@shop.com.' });
  }
  try {
    const people = await peopleWithEmail(email);
    if (!people.length) {
      return res.status(404).json({ success: false, reason: 'no_login', message: 'No Inventory or CRM login uses this email. Check the spelling, or ask your shop owner.' });
    }
    res.json({ success: true, message: 'A link to choose a new password is on its way.' });
    sendResetLinks(people).catch(err => console.error('password-reset: could not send a link', err?.message));
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'We could not send the link just now. Please try again in a minute.' });
  }
};

export const chooseNewPassword = async (req: Request, res: Response) => {
  try {
    const { token, password } = req.body ?? {};
    if (typeof password !== 'string' || password.trim().length < 8) {
      return res.status(400).json({ success: false, message: 'The new password must be at least 8 characters.' });
    }
    if (Buffer.byteLength(password) > 72) { // the most that is compared at sign-in
      return res.status(400).json({ success: false, message: 'This password is too long. Please choose one of up to 72 characters.' });
    }
    if (!(await resetPassword(token, password, req.ip))) {
      return res.status(410).json({ success: false, reason: 'link_ended', message: 'This link has ended. Please ask for a new one.' });
    }
    res.json({ success: true, message: 'Your new password is saved.' });
  } catch (error) {
    return respondWithError(res, error, { status: 500, message: 'We could not save the new password just now. Please try again in a minute.' });
  }
};
