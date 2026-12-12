import { registerAs } from '@nestjs/config';

export default registerAs('monitoring', () => ({
  metricsRetentionDays: parseInt(process.env.METRICS_RETENTION_DAYS || '90', 10),
  collectIntervalSeconds: parseInt(process.env.MONITORING_INTERVAL_SECONDS || '300', 10),
  discoveryJobConcurrency: parseInt(process.env.DISCOVERY_JOB_CONCURRENCY || '5', 10),
  monitoringJobConcurrency: parseInt(process.env.MONITORING_JOB_CONCURRENCY || '10', 10),
  firmwareJobConcurrency: parseInt(process.env.FIRMWARE_JOB_CONCURRENCY || '2', 10),
  ipmiToolPath: process.env.IPMITOOL_PATH || '/usr/bin/ipmitool',
  ipmiTimeout: parseInt(process.env.IPMI_TIMEOUT || '10', 10),
  redfishDefaultPort: parseInt(process.env.REDFISH_DEFAULT_PORT || '443', 10),
  // Opt-in: BMC certificates are self-signed almost everywhere (see verifyTls in common/utils/bmc-http.ts)
  redfishVerifySsl: process.env.REDFISH_VERIFY_SSL === 'true',
  redfishTimeout: parseInt(process.env.REDFISH_TIMEOUT || '30', 10),
  proxmoxDefaultPort: parseInt(process.env.PROXMOX_DEFAULT_PORT || '8006', 10),
  proxmoxVerifySsl: process.env.PROXMOX_VERIFY_SSL !== 'false',
  vmwareDefaultPort: parseInt(process.env.VMWARE_DEFAULT_PORT || '443', 10),
  vmwareVerifySsl: process.env.VMWARE_VERIFY_SSL === 'true',
  noVncPort: parseInt(process.env.NOVNC_PORT || '6080', 10),
  guacamoleUrl: process.env.GUACAMOLE_URL || 'http://localhost:8080/guacamole',
}));
