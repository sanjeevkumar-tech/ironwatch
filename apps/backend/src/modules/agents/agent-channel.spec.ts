import { AGENT_QUEUE_HIGH, AgentChannel, CHANNEL_UNREAD_MAX, agentArpEntries, agentNetworks, agentText } from './agent-channel';

describe('agent input checks (IW-AUD-049)', () => {
  it('cleans agent text: control characters removed, length capped, non-strings dropped', () => {
    expect(agentText('connect ECONNREFUSED 10.0.0.5:443')).toBe('connect ECONNREFUSED 10.0.0.5:443');
    expect(agentText('line1\r\nFAKE LOG LINE\u001b[31m')).toBe('line1 FAKE LOG LINE [31m');
    expect(agentText('x'.repeat(5000))).toHaveLength(300);
    expect(agentText('dc1-host', 4)).toBe('dc1-');
    expect(agentText({ evil: true })).toBeUndefined();
    expect(agentText('   ')).toBeUndefined();
  });

  it('keeps only IPv4 addresses and CIDRs as networks', () => {
    expect(
      agentNetworks(['10.12.14.0/24', '10.11.12.5', ' 10.1.0.0/16 ', '10.12.14.0/24', '999.1.1.1/24', '10.0.0.0/33', 'fe80::/10', 'evil\nline', 42, '10.0.0.0/08']),
    ).toEqual(['10.12.14.0/24', '10.11.12.5', '10.1.0.0/16', '10.0.0.0/8']);
    expect(agentNetworks('10.0.0.0/8')).toEqual([]);
    expect(agentNetworks(Array.from({ length: 500 }, (_, n) => `10.${n % 256}.${Math.floor(n / 256)}.0/24`))).toHaveLength(64);
  });

  it('keeps only well-formed ARP rows', () => {
    expect(
      agentArpEntries([
        { ip: '10.12.14.172', mac: 'AA:BB:CC:DD:EE:FF', dev: 'eth0' },
        { ip: '10.12.14.173', mac: '00:11:22:33:44:55', dev: 'eth0; rm -rf /' },
        { ip: 'not-an-ip', mac: '00:11:22:33:44:55' },
        { ip: '10.12.14.174', mac: '<script>' },
        null,
        'junk',
      ]),
    ).toEqual([
      { ip: '10.12.14.172', mac: 'aa:bb:cc:dd:ee:ff', dev: 'eth0' },
      { ip: '10.12.14.173', mac: '00:11:22:33:44:55' },
    ]);
    expect(agentArpEntries(Array.from({ length: 30 }, () => ({ ip: '10.0.0.1', mac: '00:11:22:33:44:55' })), 10)).toHaveLength(10);
    expect(agentArpEntries({ length: 5 })).toEqual([]);
  });
});

describe('AgentChannel flow control (IW-AUD-049)', () => {
  it('closes a channel instead of buffering without end when nobody reads', () => {
    const ch = new AgentChannel(1, () => undefined, () => undefined, () => undefined);
    const errors: Error[] = [];
    ch.on('error', (e) => errors.push(e));
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < CHANNEL_UNREAD_MAX / chunk.length + 2; i++) ch.deliver(chunk);
    expect(ch.destroyed).toBe(true);
    expect(ch.readableLength).toBeLessThanOrEqual(CHANNEL_UNREAD_MAX + chunk.length);
  });

  it('holds writes while the link to the agent is backed up, and resumes when it drains', async () => {
    let queued = AGENT_QUEUE_HIGH + 1;
    const frames: Buffer[] = [];
    const ch = new AgentChannel(7, (f) => frames.push(f), () => undefined, () => undefined, () => queued);
    let done = false;
    ch.write(Buffer.from('first'), () => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(frames).toHaveLength(1);
    expect(done).toBe(false);
    queued = 0;
    await new Promise((r) => setTimeout(r, 60));
    expect(done).toBe(true);
    ch.destroy();
  });
});
