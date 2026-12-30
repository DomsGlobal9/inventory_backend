import { Request, Response } from 'express';
import { resetPassword, sendResetLinks } from '../services/password-reset';
import { respondWithError } from '../utils/respondWithError';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The same answer for every email, and before looking it up: neither the words nor the time taken say who has a login. */
export const forgotPassword = (req: Request, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  if (email.length > 254 || !EMAIL.test(email)) {
    return res.status(400).json({ success: false, message: 'Check your email address. It should look like name@shop.com.' });
  }
  res.json({ success: true, message: 'If this email has a ScaleEzy login, a link to choose a new password is on its way.' });
  sendResetLinks(email).catch(err => console.error('password-reset: could not send a link', err?.message));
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
