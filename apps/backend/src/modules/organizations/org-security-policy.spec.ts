import { OrganizationsService } from './organizations.service';

/** IW-AUD-039: "require 2-step sign-in for admins" changes only through the owner's audited policy endpoint. */
describe('OrganizationsService.update and the 2-step sign-in policy', () => {
  it('ignores requireAdminMfa sent with the organization settings, keeps the other security fields', async () => {
    const update = jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'o1', settings: data.settings }));
    const prisma = {
      organization: { findUnique: jest.fn().mockResolvedValue({ settings: { security: { requireAdminMfa: true, sessionTimeoutMin: 30 } } }), update },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new OrganizationsService(prisma as any, { get: () => '0'.repeat(63) + '1' } as any, {} as any);
    await svc.update('o1', { security: { requireAdminMfa: false, sessionTimeoutMin: 60 } } as never);
    expect(update.mock.calls[0][0].data.settings.security).toEqual({ requireAdminMfa: true, sessionTimeoutMin: 60 });
  });
});
