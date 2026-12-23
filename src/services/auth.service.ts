import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';

// Every session token on the platform is signed with this. It previously fell back to the
// literal 'super_secret_jwt_key_v1' -- a value committed to this repository, so anyone who
// could read the source could mint a valid token for any user in any tenant. There is no
// safe default for a signing key: env.ts validates JWT_SECRET at boot and refuses to start
// without it, so read it from there rather than reintroducing a fallback here.
const JWT_SECRET = env.JWT_SECRET;
const JWT_EXPIRES_IN = '24h';

export class AuthService {
  static async hashPassword(password: string): Promise<string> {
    const salt = await bcrypt.genSalt(10);
    return bcrypt.hash(password, salt);
  }

  static async comparePassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  /**
   * The password as typed, or the same without stray spaces at its ends (a paste, or a phone keyboard's
   * suggestion, leaves one). A password really made with a space at its end still matches the first way.
   */
  static async passwordMatches(typed: string, hash: string): Promise<boolean> {
    const text = String(typed);
    if (await bcrypt.compare(text, hash)) return true;
    const trimmed = text.trim();
    return trimmed !== text && trimmed !== '' ? bcrypt.compare(trimmed, hash) : false;
  }

  /**
   * `signIn`: opening another app with a ticket (services/app-switch) carries on the same sign-in: its id, and its end.
   * Without it this is a new sign-in on this device. `viaConsole`: ScaleEzy support looking at a client's shop.
   */
  static generateToken(payload: { userId: string; clientId: string; sessionVersion?: number; signIn?: { id: string; until: Date }; viaConsole?: boolean }): string {
    const jwtPayload = {
      sid: payload.signIn?.id ?? crypto.randomUUID(),
      ...(payload.viaConsole ? { via: 'console' } : {}),
      sub: payload.userId,
      clientId: payload.clientId,
      // The account's session number when this was issued; see User.sessionVersion.
      sv: payload.sessionVersion ?? 0,
      iss: 'scal_easy_auth',
      aud: 'scal_easy_inventory',
    };
    if (payload.signIn) return jwt.sign({ ...jwtPayload, exp: Math.floor(payload.signIn.until.getTime() / 1000) }, JWT_SECRET);
    return jwt.sign(jwtPayload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
  }

  static verifyToken(token: string): any {
    return jwt.verify(token, JWT_SECRET, {
      issuer: 'scal_easy_auth',
      audience: 'scal_easy_inventory'
    });
  }

  // Platform Admin tokens are deliberately a distinct iss/aud pair so a leaked/misused
  // client token can never be mistaken for (or replayed as) a platform-admin one, and
  // vice versa -- verifyToken() above will reject a platform admin token outright.
  static generatePlatformAdminToken(payload: { platformAdminId: string; sessionVersion?: number }): string {
    const jwtPayload = {
      sub: payload.platformAdminId,
      sv: payload.sessionVersion ?? 0,
      iss: 'scal_easy_platform_admin',
      aud: 'scal_easy_platform_console',
    };
    return jwt.sign(jwtPayload, JWT_SECRET, { expiresIn: '8h' });
  }

  static verifyPlatformAdminToken(token: string): any {
    return jwt.verify(token, JWT_SECRET, {
      issuer: 'scal_easy_platform_admin',
      audience: 'scal_easy_platform_console'
    });
  }
}
