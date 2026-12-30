import { bySerial, compareAddress } from './serial-order';

describe('Serial order of servers', () => {
  it('orders IPv4 addresses by number, then names naturally, empty last', () => {
    const list = ['10.12.13.100', '', '10.12.13.9', 'srv10', '10.12.14.1', null, 'srv2', '10.12.13.28'];
    expect([...list].sort(compareAddress)).toEqual(['10.12.13.9', '10.12.13.28', '10.12.13.100', '10.12.14.1', 'srv2', 'srv10', '', null]);
  });

  it('uses the host address, else the BMC one, and puts address-less chassis last by name', () => {
    const rows = [
      { id: '1', hostname: 'iDRAC 10.12.13.37', ipAddress: '10.12.13.37', ipmiAddress: null },
      { id: '2', hostname: 'Supermicro chassis R1R4 U14-17', ipAddress: null, ipmiAddress: null },
      { id: '3', hostname: 'iLO 10.12.13.31', ipAddress: '10.12.13.31', ipmiAddress: '10.12.13.31' },
      { id: '4', hostname: 'BMC only', ipAddress: null, ipmiAddress: '10.12.13.30' },
      { id: '5', hostname: 'Supermicro chassis R1R1 U13-17', ipAddress: null, ipmiAddress: null },
    ];
    expect(bySerial(rows).map((r) => r.id)).toEqual(['4', '3', '1', '5', '2']);
  });
});
