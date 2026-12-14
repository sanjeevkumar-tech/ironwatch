import { BadRequestException } from '@nestjs/common';
import { VmwareController } from './vmware.controller';

describe('VMware VM power: only the four actions (IW-AUD-051)', () => {
  const svc = {
    hostOfVm: jest.fn(async () => 'host-1'),
    powerOnVM: jest.fn(async () => ({ success: true })),
    powerOffVM: jest.fn(async () => ({ success: true })),
    rebootVM: jest.fn(async () => ({ success: true })),
    suspendVM: jest.fn(async () => ({ success: true })),
  };
  const ctl = new VmwareController(svc as never);

  it('refuses an action it does not know instead of switching the VM on', async () => {
    await expect(ctl.vmPowerAction('vm-1', 'o1', { action: 'destroy' } as never)).rejects.toThrow(BadRequestException);
    expect(svc.powerOnVM).not.toHaveBeenCalled();
  });

  it('runs the four actions', async () => {
    await ctl.vmPowerAction('vm-1', 'o1', { action: 'powerOn' });
    await ctl.vmPowerAction('vm-1', 'o1', { action: 'powerOff' });
    await ctl.vmPowerAction('vm-1', 'o1', { action: 'reset' });
    await ctl.vmPowerAction('vm-1', 'o1', { action: 'suspend' });
    expect(svc.powerOnVM).toHaveBeenCalledTimes(1);
    expect(svc.powerOffVM).toHaveBeenCalledTimes(1);
    expect(svc.rebootVM).toHaveBeenCalledTimes(1);
    expect(svc.suspendVM).toHaveBeenCalledTimes(1);
  });
});
