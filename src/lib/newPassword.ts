import { AuthService } from '../services/auth.service';
import { encryptCredential } from './credentialEncryption';

/**
 * What changes on an account when its password does. Both copies: the hash signs people in, and the encrypted one is what
 * Team & Users shows. The session number goes up, which ends every sign-in made with the old password. Call forgetIdentity
 * after saving it.
 */
export const newPassword = async (password: string) => ({
  password: await AuthService.hashPassword(password),
  passwordEncrypted: encryptCredential(password),
  sessionVersion: { increment: 1 }
});
