import { jest } from '@jest/globals';

const argon2Mock = { hash: jest.fn(async (p: string) => `hashed:${p}`), verify: jest.fn() };
jest.unstable_mockModule('argon2', () => ({ ...argon2Mock, default: argon2Mock }));

const { InvitesService } = await import('./invites.service');
const { OrganizationsService } = await import('./organizations.service');
const { createHash } = await import('crypto');

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('Inviting people', () => {
  const owner = { sub: 'owner-1', isSuperAdmin: true, username: 'pooja' };

  function setup(existingUser: { id: string } | null) {
    const prisma: any = {
      user: {
        findUnique: jest.fn(async ({ where }: any) => (where.email ? existingUser : null)),
        create: jest.fn(async () => ({ id: 'new-user' })),
        update: jest.fn(async () => ({ email: 'sanjeeb.kumar@webyne.com' })),
        findFirst: jest.fn(),
      },
      organizationMember: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => ({ id: 'm1', ...data, user: { id: data.userId } })),
      },
      refreshToken: { updateMany: jest.fn(async () => ({ count: 2 })) },
      session: { updateMany: jest.fn(async () => ({ count: 1 })) },
      organization: { findUnique: jest.fn(async () => ({ name: 'Webyne' })) },
    };
    const config = { get: (k: string) => (k === 'app.url' ? 'https://iw.webyne.com' : '0'.repeat(64)) };
    const sendEmail = jest.fn(async () => true);
    const invites = new InvitesService(prisma, config as any, { emailConfigured: true, sendEmail } as any, { log: jest.fn() } as any);
    const orgs = new OrganizationsService(prisma, config as any, invites);
    return { prisma, orgs, invites, sendEmail };
  }

  it('creates an account without a password for a new email and returns a one-time link', async () => {
    const { prisma, orgs, sendEmail } = setup(null);
    const res: any = await orgs.inviteMember('org-1', { email: 'Sanjeeb.Kumar@webyne.com', role: 'MEMBER' as any }, owner);
    expect(prisma.user.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ email: 'sanjeeb.kumar@webyne.com', username: 'sanjeeb.kumar', passwordHash: null }) }));
    expect(res.invite.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Only the hash of the link is stored
    const stored = prisma.user.update.mock.calls[0][0].data.passwordResetToken;
    expect(stored).toBe(createHash('sha256').update(res.invite.token).digest('hex'));
    expect(res.invite.emailed).toBe(true);
    expect((sendEmail.mock.calls[0] as any)[2]).toContain(`https://iw.webyne.com/invite/${res.invite.token}`);
  });

  it('just adds someone who already has an account', async () => {
    const { prisma, orgs } = setup({ id: 'u-existing' });
    const res: any = await orgs.inviteMember('org-1', { email: 'ops@webyne.com', role: 'VIEWER' as any }, owner);
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(res.invite).toBeNull();
    expect(res.userId).toBe('u-existing');
  });

  it('does not let an org admin pull in an account that belongs to another organization (IW-AUD-014)', async () => {
    const admin = { sub: 'admin-1', isSuperAdmin: false, username: 'orgadmin' };
    const { prisma, orgs } = setup({ id: 'u-elsewhere' });
    prisma.user.findUnique.mockImplementation(async ({ where }: any) =>
      where.email ? { id: 'u-elsewhere' } : { isSuperAdmin: false, memberships: [{ organizationId: 'org-other' }] },
    );
    await expect(orgs.inviteMember('org-1', { email: 'victim@other.com', role: 'VIEWER' as any }, admin)).rejects.toThrow('another organization');
    // ...not by id either
    await expect(orgs.inviteMember('org-1', { userId: 'u-elsewhere', role: 'VIEWER' as any }, admin)).rejects.toThrow('another organization');
    expect(prisma.organizationMember.create).not.toHaveBeenCalled();
  });

  it('does not let an org admin add a super administrator', async () => {
    const admin = { sub: 'admin-1', isSuperAdmin: false };
    const { prisma, orgs } = setup({ id: 'u-root' });
    prisma.user.findUnique.mockImplementation(async ({ where }: any) => (where.email ? { id: 'u-root' } : { isSuperAdmin: true, memberships: [] }));
    await expect(orgs.inviteMember('org-1', { email: 'root@webyne.com', role: 'VIEWER' as any }, admin)).rejects.toThrow('super administrator');
  });

  it('lets an org admin add back someone whose only organization was this one', async () => {
    const admin = { sub: 'admin-1', isSuperAdmin: false };
    const { prisma, orgs } = setup({ id: 'u-former' });
    prisma.user.findUnique.mockImplementation(async ({ where }: any) => (where.email ? { id: 'u-former' } : { isSuperAdmin: false, memberships: [] }));
    const res: any = await orgs.inviteMember('org-1', { email: 'former@webyne.com', role: 'VIEWER' as any }, admin);
    expect(res.userId).toBe('u-former');
  });

  it('lets the invited person choose a password once', async () => {
    const { prisma, invites } = setup(null);
    prisma.user.findFirst.mockResolvedValueOnce({ id: 'new-user', email: 'sanjeeb.kumar@webyne.com', memberships: [{ organization: { id: 'org-1', name: 'Webyne' } }] });
    await invites.accept('a'.repeat(43), { password: 'Rack42Server!', firstName: 'Sanjeeb' });
    expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ passwordHash: 'hashed:Rack42Server!', passwordResetToken: null, firstName: 'Sanjeeb' }) }));
    // The same link a second time finds nobody
    prisma.user.findFirst.mockResolvedValueOnce(null);
    await expect(invites.accept('a'.repeat(43), { password: 'Rack42Server!' })).rejects.toThrow('not valid any more');
  });

  it('gives a member who lost their password a reset link, owner/admin accounts only by an owner', async () => {
    const { prisma, orgs, sendEmail } = setup(null);
    const members: Record<string, any> = {
      'owner-amrit': { role: 'OWNER', organization: { name: 'Webyne' }, user: { passwordHash: 'argon2:old', authProvider: 'LOCAL', isActive: true } },
      'admin-1': { role: 'ADMIN' },
      'member-fresh': { role: 'MEMBER', organization: { name: 'Webyne' }, user: { passwordHash: null, authProvider: 'LOCAL', isActive: true } },
      'member-ldap': { role: 'MEMBER', organization: { name: 'Webyne' }, user: { passwordHash: 'x', authProvider: 'LDAP', isActive: true } },
    };
    prisma.organizationMember.findUnique.mockImplementation(async ({ where }: any) => members[where.organizationId_userId.userId] ?? null);

    // An admin may not take over the owner's account
    await expect(orgs.resetLink('org-1', 'owner-amrit', { sub: 'admin-1', username: 'pooja' })).rejects.toThrow('Only an owner');
    expect(prisma.user.update).not.toHaveBeenCalled();

    const res: any = await orgs.resetLink('org-1', 'owner-amrit', owner);
    expect(res.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(prisma.user.update.mock.calls[0][0].data.passwordResetToken).toBe(createHash('sha256').update(res.token).digest('hex'));
    expect((sendEmail.mock.calls[0] as any)[1]).toContain('password');
    expect((sendEmail.mock.calls[0] as any)[2]).toContain('Choose a new password');

    // Someone who never set a password gets the invitation flow instead; LDAP people have no local password
    await expect(orgs.resetLink('org-1', 'member-fresh', owner)).rejects.toThrow('New invitation link');
    await expect(orgs.resetLink('org-1', 'member-ldap', owner)).rejects.toThrow('LDAP');
    await expect(orgs.resetLink('org-1', 'nobody', owner)).rejects.toThrow('Member not found');
  });

  it('an organization cannot make a password link for an account that is not its alone (IW-AUD-001)', async () => {
    const { prisma, orgs } = setup(null);
    const local = (passwordHash: string | null) => ({ role: 'MEMBER', organization: { name: 'Evil Corp' }, user: { passwordHash, authProvider: 'LOCAL', isActive: true } });
    const members: Record<string, any> = {
      'evil-owner': { role: 'OWNER' },
      'super-admin': local('argon2:x'),
      'other-org-member': local('argon2:x'),
      'other-org-pending': local(null),
      'only-ours': local('argon2:x'),
    };
    const users: Record<string, any> = {
      'super-admin': { isSuperAdmin: true, memberships: [] },
      'other-org-member': { isSuperAdmin: false, memberships: [{ organizationId: 'org-victim' }] },
      'other-org-pending': { isSuperAdmin: false, memberships: [{ organizationId: 'org-victim' }] },
      'only-ours': { isSuperAdmin: false, memberships: [] },
    };
    prisma.organizationMember.findUnique.mockImplementation(async ({ where }: any) => members[where.organizationId_userId.userId] ?? null);
    prisma.user.findUnique.mockImplementation(async ({ where }: any) => users[where.id] ?? null);
    const evilOwner = { sub: 'evil-owner', username: 'evil' };

    // Added by email to their own organization, then a link: that was the takeover
    await expect(orgs.resetLink('org-evil', 'super-admin', evilOwner)).rejects.toThrow('another organization');
    await expect(orgs.resetLink('org-evil', 'other-org-member', evilOwner)).rejects.toThrow('another organization');
    await expect(orgs.renewInvite('org-evil', 'other-org-pending', evilOwner)).rejects.toThrow('another organization');
    expect(prisma.user.update).not.toHaveBeenCalled();
    // Only memberships elsewhere count
    expect(prisma.user.findUnique.mock.calls[0][0].select.memberships.where).toEqual({ organizationId: { not: 'org-evil' } });

    // Someone who is only ours still gets one, and a super admin may make one for anybody
    expect(((await orgs.resetLink('org-evil', 'only-ours', evilOwner)) as any).token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(((await orgs.resetLink('org-evil', 'other-org-member', owner)) as any).token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('a reset link changes the password, clears a lockout and signs the old sessions out', async () => {
    const { prisma, invites } = setup(null);
    const amrit = { id: 'owner-amrit', email: 'amrit@webyne.com', firstName: 'Amrit', lastName: 'Singh', passwordHash: 'argon2:old', memberships: [{ organization: { id: 'org-1', name: 'Webyne' } }] };
    prisma.user.findFirst.mockResolvedValue(amrit);
    expect(await invites.describe('b'.repeat(43))).toMatchObject({ email: 'amrit@webyne.com', reset: true });
    // The look-up is by hash, for a local account that is active; a password already set no longer excludes it
    expect(prisma.user.findFirst.mock.calls[0][0].where).toMatchObject({ isActive: true, authProvider: 'LOCAL' });
    expect(prisma.user.findFirst.mock.calls[0][0].where).not.toHaveProperty('passwordHash');

    const out = await invites.accept('b'.repeat(43), { password: 'Rack42Server!' });
    expect(out).toEqual({ email: 'amrit@webyne.com', reset: true });
    expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ passwordHash: 'hashed:Rack42Server!', passwordResetToken: null, failedLoginAttempts: 0, lockedUntil: null }) }));
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({ where: { userId: 'owner-amrit', isRevoked: false }, data: { isRevoked: true, revokedAt: expect.any(Date) } });
    // Access tokens of the old sessions end now too, not 15 minutes later (IW-AUD-010)
    expect(prisma.session.updateMany).toHaveBeenCalledWith({ where: { userId: 'owner-amrit', isActive: true }, data: { isActive: false } });

    // A first-time invitation does not touch sessions (there are none)
    prisma.refreshToken.updateMany.mockClear();
    prisma.user.findFirst.mockResolvedValue({ ...amrit, id: 'new-user', passwordHash: null });
    expect(await invites.accept('c'.repeat(43), { password: 'Rack42Server!' })).toMatchObject({ reset: false });
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('refuses malformed links without asking the database', async () => {
    const { prisma, invites } = setup(null);
    await expect(invites.describe('../../etc')).rejects.toThrow('not valid');
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });
});
