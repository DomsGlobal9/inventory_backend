import { Request, Response, NextFunction } from 'express';
import { AuthService } from '../services/auth.service';
import { prisma } from '../lib/prisma';
import { isProven } from '../services/super-admin/proven';

export interface PlatformAdminIdentity {
  id: string;
  name: string;
  email: string;
}

/** The Console person at the other end of a live line that is still open, as of now; null when signed out or switched off. */
export async function adminStillHere(req: Request): Promise<boolean> {
  let decoded: any;
  try { decoded = AuthService.verifyPlatformAdminToken(req.cookies?.platform_admin_token); } catch { return false; }
  const admin = await prisma.platformAdmin.findUnique({ where: { id: decoded.sub }, select: { status: true, sessionVersion: true } });
  return admin?.status === 'ACTIVE' && admin.sessionVersion === (typeof decoded.sv === 'number' ? decoded.sv : 0);
}

// Guards every /api/v1/admin/* route. Deliberately separate from `authenticate` --
// a platform admin is not a `User` row and carries no `clientId`, so it must never be
// able to fall through into tenant-scoped routes via this cookie.
export const verifyPlatformAdmin = async (req: Request, res: Response, next: NextFunction) => {
  // Super Admin's signed call (routes/super-admin-door.routes.ts): it has checked the person, and named them.
  if (isProven(req)) return next();
  try {
    const token = req.cookies?.platform_admin_token;

    if (!token) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Missing platform admin session' });
    }

    const decoded = AuthService.verifyPlatformAdminToken(token);

    const admin = await prisma.platformAdmin.findUnique({ where: { id: decoded.sub } });

    if (!admin || admin.status !== 'ACTIVE') {
      return res.status(401).json({ success: false, message: 'Unauthorized: Invalid or inactive platform admin' });
    }
    if ((typeof decoded.sv === 'number' ? decoded.sv : 0) !== admin.sessionVersion) {
      return res.status(401).json({ success: false, message: 'Unauthorized: This sign-in has ended. Sign in again.' });
    }

    (req as any).platformAdmin = { id: admin.id, name: admin.name, email: admin.email } as PlatformAdminIdentity;
    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Unauthorized: Invalid or expired platform admin session' });
  }
};
