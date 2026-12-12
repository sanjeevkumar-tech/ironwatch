import { PrismaClient, OrgRole, AssetType, AssetStatus, AuthProvider } from '@prisma/client';
import * as argon2 from 'argon2';

const prisma = new PrismaClient();

async function main() {
  console.info('🌱 Starting database seed...');

  // Create super admin user. In production never with the password printed in the docs (IW-AUD-013):
  // the seed only creates the account once, so this matters for a new installation.
  const DOC_DEFAULT = 'Admin@NexusBMC2024!';
  const chosen = process.env.ADMIN_PASSWORD || DOC_DEFAULT;
  if (process.env.NODE_ENV === 'production' && (chosen === DOC_DEFAULT || chosen.length < 12)) {
    throw new Error('Set ADMIN_PASSWORD in .env to a random value of at least 12 characters (openssl rand -base64 18); the documented default is refused in production.');
  }
  const adminPasswordHash = await argon2.hash(chosen);

  const adminUser = await prisma.user.upsert({
    where: { email: process.env.ADMIN_EMAIL || 'admin@nexusbmc.local' },
    update: {},
    create: {
      email: process.env.ADMIN_EMAIL || 'admin@nexusbmc.local',
      username: 'admin',
      passwordHash: adminPasswordHash,
      firstName: 'System',
      lastName: 'Administrator',
      isActive: true,
      isSuperAdmin: true,
      emailVerified: true,
      authProvider: AuthProvider.LOCAL,
    },
  });

  console.info(`✅ Admin user: ${adminUser.email}`);

  // Create default organization
  const defaultOrg = await prisma.organization.upsert({
    where: { slug: 'default' },
    update: {},
    create: {
      name: 'Default Organization',
      slug: 'default',
      description: 'Default Webyne IronWatch organization',
      isActive: true,
      plan: 'ENTERPRISE',
    },
  });

  console.info(`✅ Default organization: ${defaultOrg.name}`);

  // Add admin to organization
  await prisma.organizationMember.upsert({
    where: {
      organizationId_userId: {
        organizationId: defaultOrg.id,
        userId: adminUser.id,
      },
    },
    update: {},
    create: {
      organizationId: defaultOrg.id,
      userId: adminUser.id,
      role: OrgRole.OWNER,
    },
  });

  // Demo user + sample assets are opt-in. A production database must not get a
  // login with a publicly known password or fake servers.
  const seedDemo = process.env.SEED_DEMO_DATA === 'true';

  if (seedDemo) {
    const demoPasswordHash = await argon2.hash('Demo@NexusBMC2024!');
    const demoUser = await prisma.user.upsert({
      where: { email: 'demo@nexusbmc.local' },
      update: {},
      create: {
        email: 'demo@nexusbmc.local',
        username: 'demo',
        passwordHash: demoPasswordHash,
        firstName: 'Demo',
        lastName: 'User',
        isActive: true,
        isSuperAdmin: false,
        emailVerified: true,
        authProvider: AuthProvider.LOCAL,
      },
    });

    await prisma.organizationMember.upsert({
      where: {
        organizationId_userId: {
          organizationId: defaultOrg.id,
          userId: demoUser.id,
        },
      },
      update: {},
      create: {
        organizationId: defaultOrg.id,
        userId: demoUser.id,
        role: OrgRole.MEMBER,
      },
    });

    console.info(`✅ Demo user: ${demoUser.email}`);
  }

  // Create default team
  const defaultTeam = await prisma.team.upsert({
    where: { id: 'seed-team-infrastructure' },
    update: {},
    create: {
      id: 'seed-team-infrastructure',
      organizationId: defaultOrg.id,
      name: 'Infrastructure Team',
      description: 'Core infrastructure management team',
    },
  });

  console.info(`✅ Default team: ${defaultTeam.name}`);

  // Create default project
  const defaultProject = await prisma.project.upsert({
    where: { id: 'seed-project-datacenter' },
    update: {},
    create: {
      id: 'seed-project-datacenter',
      organizationId: defaultOrg.id,
      name: 'Main Datacenter',
      description: 'Primary datacenter infrastructure',
      color: '#3B82F6',
    },
  });

  console.info(`✅ Default project: ${defaultProject.name}`);

  // Create sample assets for demo
  const sampleAssets = [
    {
      hostname: 'server-001.lab.local',
      ipAddress: '192.168.1.101',
      ipmiAddress: '192.168.1.201',
      vendor: 'Dell',
      model: 'PowerEdge R750',
      serialNumber: 'ABC123456',
      firmwareVersion: '1.9.3',
      assetType: AssetType.SERVER,
      status: AssetStatus.ONLINE,
      datacenter: 'DC-01',
      rack: 'RACK-A01',
      rackUnit: '1U',
    },
    {
      hostname: 'server-002.lab.local',
      ipAddress: '192.168.1.102',
      ipmiAddress: '192.168.1.202',
      vendor: 'HPE',
      model: 'ProLiant DL380 Gen10',
      serialNumber: 'DEF789012',
      firmwareVersion: '2.52',
      assetType: AssetType.SERVER,
      status: AssetStatus.ONLINE,
      datacenter: 'DC-01',
      rack: 'RACK-A01',
      rackUnit: '3U',
    },
    {
      hostname: 'server-003.lab.local',
      ipAddress: '192.168.1.103',
      ipmiAddress: '192.168.1.203',
      vendor: 'Supermicro',
      model: 'SYS-220P-C9R',
      serialNumber: 'GHI345678',
      firmwareVersion: '3.88.02',
      assetType: AssetType.SERVER,
      status: AssetStatus.DEGRADED,
      datacenter: 'DC-01',
      rack: 'RACK-A02',
      rackUnit: '1U',
    },
    {
      hostname: 'esxi-001.lab.local',
      ipAddress: '192.168.1.110',
      vendor: 'VMware',
      model: 'ESXi',
      firmwareVersion: '8.0.3',
      assetType: AssetType.VMWARE_HOST,
      status: AssetStatus.ONLINE,
      datacenter: 'DC-01',
      rack: 'RACK-B01',
    },
    {
      hostname: 'proxmox-001.lab.local',
      ipAddress: '192.168.1.120',
      vendor: 'Proxmox',
      model: 'Proxmox VE',
      firmwareVersion: '8.3',
      assetType: AssetType.PROXMOX_NODE,
      status: AssetStatus.ONLINE,
      datacenter: 'DC-01',
      rack: 'RACK-B02',
    },
  ];

  for (const assetData of seedDemo ? sampleAssets : []) {
    const existing = await prisma.asset.findFirst({
      where: {
        organizationId: defaultOrg.id,
        hostname: assetData.hostname,
      },
    });

    if (!existing) {
      const asset = await prisma.asset.create({
        data: {
          ...assetData,
          organizationId: defaultOrg.id,
          lastSeenAt: new Date(),
          discoveredAt: new Date(),
        },
      });
      console.info(`  ✅ Asset: ${asset.hostname}`);
    }
  }

  // Create default alert channels (demo - no real credentials)
  const emailChannel = await prisma.alertChannel.upsert({
    where: { id: 'seed-channel-email' },
    update: {},
    create: {
      id: 'seed-channel-email',
      organizationId: defaultOrg.id,
      createdById: adminUser.id,
      name: 'Email Alerts',
      type: 'EMAIL',
      config: {
        to: ['admin@nexusbmc.local'],
        subject: '[Webyne IronWatch] Alert: {{alertName}}',
      },
      isActive: true,
    },
  });

  console.info(`✅ Alert channel: ${emailChannel.name}`);

  // Create default alert rules
  const tempAlertRule = await prisma.alertRule.upsert({
    where: { id: 'seed-rule-cpu-temp' },
    update: {},
    create: {
      id: 'seed-rule-cpu-temp',
      organizationId: defaultOrg.id,
      createdById: adminUser.id,
      name: 'High CPU Temperature',
      description: 'Alert when CPU temperature exceeds 80°C',
      metricType: 'CPU_TEMP',
      condition: 'GREATER_THAN',
      threshold: 80,
      severity: 'WARNING',
      isActive: true,
      channelIds: [emailChannel.id],
      cooldownMinutes: 30,
    },
  });

  const fanAlertRule = await prisma.alertRule.upsert({
    where: { id: 'seed-rule-fan-failure' },
    update: {},
    create: {
      id: 'seed-rule-fan-failure',
      organizationId: defaultOrg.id,
      createdById: adminUser.id,
      name: 'Fan Speed Critical',
      description: 'Alert when fan speed drops below threshold',
      metricType: 'FAN_SPEED',
      condition: 'LESS_THAN',
      threshold: 500,
      severity: 'CRITICAL',
      isActive: true,
      channelIds: [emailChannel.id],
      cooldownMinutes: 10,
    },
  });

  const inletAlertRule = await prisma.alertRule.upsert({
    where: { id: 'seed-rule-inlet-temp' },
    update: {},
    create: {
      id: 'seed-rule-inlet-temp',
      organizationId: defaultOrg.id,
      createdById: adminUser.id,
      name: 'High Inlet Temperature',
      description: 'Cold-aisle air entering the server is above 32 °C (ASHRAE A1 allowable maximum)',
      metricType: 'INLET_TEMP',
      condition: 'GREATER_THAN',
      threshold: 32,
      severity: 'WARNING',
      isActive: true,
      channelIds: [emailChannel.id],
      cooldownMinutes: 30,
    },
  });

  const offlineAlertRule = await prisma.alertRule.upsert({
    where: { id: 'seed-rule-server-offline' },
    update: {},
    create: {
      id: 'seed-rule-server-offline',
      organizationId: defaultOrg.id,
      createdById: adminUser.id,
      name: 'Server Offline',
      description: 'The BMC has not answered for 15 minutes (three checks in a row)',
      condition: 'OFFLINE',
      severity: 'CRITICAL',
      isActive: true,
      channelIds: [emailChannel.id],
      cooldownMinutes: 15,
      evaluationWindow: 15,
      notifyOnResolve: true,
    },
  });

  console.info(
    `✅ Alert rules: ${tempAlertRule.name}, ${fanAlertRule.name}, ${inletAlertRule.name}, ${offlineAlertRule.name}`,
  );

  console.info('\n🎉 Database seeded successfully!');
  console.info('\n📋 Default Credentials:');
  console.info(
    `   Admin: ${process.env.ADMIN_EMAIL || 'admin@nexusbmc.local'} / ${
      process.env.ADMIN_PASSWORD ? '(ADMIN_PASSWORD from env)' : 'Admin@NexusBMC2024! (change it now)'
    }`,
  );
  if (seedDemo) console.info('   Demo:  demo@nexusbmc.local / Demo@NexusBMC2024!');
}

main()
  .catch((e) => {
    console.error('❌ Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
