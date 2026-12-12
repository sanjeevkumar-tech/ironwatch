import axios from 'axios';
import { ProxmoxService } from './proxmox.service';

describe('ProxmoxService sign-in', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  const setup = (apiUrl: string, agents: { id: string; allowedNetworks: string[] }[] = []) => {
    const cluster = {
      id: 'c1',
      organizationId: 'org-1',
      apiUrl,
      verifySsl: false,
      nodes: [{ asset: { credentials: [{ id: 'cred-1', username: 'root@pam' }] } }],
    };
    const prisma = {
      proxmoxCluster: { findFirst: jest.fn().mockResolvedValue(cluster) },
      agent: { findMany: jest.fn().mockResolvedValue(agents) },
    };
    const credentials = { decryptPassword: jest.fn().mockResolvedValue('s3cret pass&word') };
    const tunnelAgent = { tunnel: true };
    const tunnel = { httpsAgentFor: jest.fn().mockReturnValue(tunnelAgent) };
    const post = jest.fn().mockResolvedValue({ data: { data: { ticket: 'T', CSRFPreventionToken: 'C' } } });
    const create = jest.spyOn(axios, 'create').mockReturnValue({ post } as never);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new ProxmoxService(prisma as any, credentials as any, tunnel as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { svc: svc as any, post, create, tunnel, tunnelAgent };
  };

  it('sends the password in the form body, never in the URL (IW-AUD-023)', async () => {
    process.env.PRIVATE_BMC_REQUIRES_AGENT = 'true';
    const { svc, post, create } = setup('https://203.0.113.5:8006');
    await svc.getTicket('c1');
    const [path, body, config] = post.mock.calls[0];
    expect(path).toBe('/access/ticket');
    expect(config.params).toBeUndefined();
    expect(new URLSearchParams(body).get('password')).toBe('s3cret pass&word');
    expect(new URLSearchParams(body).get('username')).toBe('root@pam');
    expect(config.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(create.mock.calls[0][0]).toMatchObject({ maxRedirects: 0, proxy: false });
  });

  it('reaches a private cluster through the DC agent that covers its address', async () => {
    process.env.PRIVATE_BMC_REQUIRES_AGENT = 'true';
    const { svc, create, tunnel, tunnelAgent } = setup('https://10.12.14.20:8006', [{ id: 'agent-1', allowedNetworks: ['10.12.14.0/24'] }]);
    await svc.getTicket('c1');
    expect(tunnel.httpsAgentFor).toHaveBeenCalledWith('agent-1');
    expect(create.mock.calls[0][0].httpsAgent).toBe(tunnelAgent);
  });

  it('refuses a private cluster no agent covers', async () => {
    process.env.PRIVATE_BMC_REQUIRES_AGENT = 'true';
    const { svc, post } = setup('https://127.0.0.1:8006');
    await expect(svc.getTicket('c1')).rejects.toThrow(/private address/);
    expect(post).not.toHaveBeenCalled();
  });
});
