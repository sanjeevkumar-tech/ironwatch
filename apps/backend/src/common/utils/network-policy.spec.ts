import { assertDirectBmcAllowed, ipv6Bytes, isPrivateAddress, privateBmcRequiresAgent, resolveDirectBmc } from './network-policy';

describe('network policy', () => {
  afterEach(() => {
    delete process.env.PRIVATE_BMC_REQUIRES_AGENT;
  });

  it.each([
    ['10.10.1.50', true],
    ['172.16.0.1', true],
    ['172.31.255.254', true],
    ['172.32.0.1', false],
    ['192.168.1.5', true],
    ['100.64.0.9', true],
    ['127.0.0.1', true],
    ['169.254.1.1', true],
    ['103.99.38.33', false],
    ['8.8.8.8', false],
    ['::1', true],
    ['fd00::5', true],
    ['::ffff:10.0.0.1', true],
    ['2001:4860::8888', false],
    // IW-AUD-021: the ranges and spellings the first version missed
    ['0.0.0.0', true],
    ['0.1.2.3', true],
    ['192.0.0.170', true],
    ['198.18.0.1', true],
    ['224.0.0.251', true],
    ['255.255.255.255', true],
    ['::', true],
    ['[::1]', true],
    ['::ffff:7f00:1', true], // how URL() writes ::ffff:127.0.0.1
    ['::ffff:a00:1', true],
    ['::ffff:808:808', false],
    ['0:0:0:0:0:ffff:7f00:0001', true],
    ['::127.0.0.1', true], // IPv4-compatible
    ['64:ff9b::a00:1', true], // NAT64 of 10.0.0.1
    ['64:ff9b::7f00:1', true],
    ['64:ff9b::808:808', false], // NAT64 of 8.8.8.8
    ['64:ff9b:1::5', true], // local-use NAT64
    ['2002:7f00:1::', true], // 6to4 of 127.0.0.1
    ['2002:a9fe:a9fe::1', true], // 6to4 of 169.254.169.254
    ['2002:808:808::1', false],
    ['2001:0:4136:e378::1', true], // Teredo
    ['fe80::1%eth0', true],
    ['fec0::1', true],
    ['ff02::1', true],
    ['FD12:3456::1', true],
    ['2606:4700:4700::1111', false],
    ['bmc.example.com', false],
  ])('%s private=%s', (ip, expected) => {
    expect(isPrivateAddress(ip)).toBe(expected);
  });

  it('reads every IPv6 spelling into the same bytes', () => {
    const loopMapped = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1];
    expect(ipv6Bytes('::ffff:127.0.0.1')).toEqual(loopMapped);
    expect(ipv6Bytes('::ffff:7f00:1')).toEqual(loopMapped);
    expect(ipv6Bytes('0:0:0:0:0:ffff:7f00:1')).toEqual(loopMapped);
    expect(ipv6Bytes('1::')).toEqual([0, 1, ...Array(14).fill(0)]);
    expect(ipv6Bytes('10.0.0.1')).toBeNull();
  });

  it('gives ipmitool the address that was checked, not the name (no DNS rebinding)', async () => {
    process.env.PRIVATE_BMC_REQUIRES_AGENT = 'true';
    await expect(resolveDirectBmc('localhost')).rejects.toThrow(/private address/);
    await expect(resolveDirectBmc('0.0.0.0')).rejects.toThrow(/private address/);
    await expect(resolveDirectBmc('[::ffff:7f00:1]')).rejects.toThrow(/private address/);
    await expect(resolveDirectBmc('203.0.113.10')).resolves.toBe('203.0.113.10');
    process.env.PRIVATE_BMC_REQUIRES_AGENT = 'false';
    await expect(resolveDirectBmc('localhost')).resolves.toBe('localhost');
  });

  it('is on by default in production and can be switched off explicitly', () => {
    const env = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      expect(privateBmcRequiresAgent()).toBe(true);
      process.env.PRIVATE_BMC_REQUIRES_AGENT = 'false';
      expect(privateBmcRequiresAgent()).toBe(false);
    } finally {
      process.env.NODE_ENV = env;
    }
  });

  it('refuses direct private targets and allows public ones', async () => {
    process.env.PRIVATE_BMC_REQUIRES_AGENT = 'true';
    await expect(assertDirectBmcAllowed('10.10.1.50')).rejects.toThrow(/DC agent/);
    await expect(assertDirectBmcAllowed('localhost')).rejects.toThrow(/private address/); // names are resolved
    await expect(assertDirectBmcAllowed('103.99.38.33')).resolves.toBeUndefined();
    await expect(assertDirectBmcAllowed('0.0.0.0')).rejects.toThrow(/private address/);
    await expect(assertDirectBmcAllowed('::ffff:7f00:1')).rejects.toThrow(/private address/);
  });
});
