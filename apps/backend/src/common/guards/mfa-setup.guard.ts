import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

/** Paths still open to someone who must set up 2-step sign-in first: their account, sign-in and 2-step setup. */
const OPEN = /^\/api\/v1\/auth\//;

/**
 * When the organization requires 2-step sign-in for owners and admins, such a user without it can only reach the
 * sign-in / 2-step setup routes. Everything else answers 403 with code MFA_SETUP_REQUIRED, which the web app turns
 * into the setup page.
 */
@Injectable()
export class MfaSetupGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<{ user?: { mfaSetupRequired?: boolean }; originalUrl?: string; url: string }>();
    if (!req.user?.mfaSetupRequired) return true;
    const path = (req.originalUrl ?? req.url).split('?')[0];
    if (OPEN.test(path)) return true;
    throw new ForbiddenException({ statusCode: 403, code: 'MFA_SETUP_REQUIRED', message: '2-step sign-in is required for your account (organization owners and admins, and super administrators). Set it up to continue.' });
  }
}
