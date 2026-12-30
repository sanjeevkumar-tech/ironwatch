const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** An IPv4 address as one number (10.12.13.9 before 10.12.13.10), or null for anything else. */
function ipv4(value: string): number | null {
  const m = IPV4.exec(value);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.some((p) => p > 255) ? null : parts.reduce((n, p) => n * 256 + p, 0);
}

/**
 * Orders addresses the way people read them: IPv4 by number, other text naturally (srv2 before srv10),
 * IPv4 before names, and empty values last.
 */
export function compareAddress(a: string | null | undefined, b: string | null | undefined): number {
  const x = a?.trim() ?? '';
  const y = b?.trim() ?? '';
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  const nx = ipv4(x);
  const ny = ipv4(y);
  if (nx !== null && ny !== null) return nx - ny;
  if (nx !== null || ny !== null) return nx !== null ? -1 : 1;
  return natural.compare(x, y);
}

export interface SerialRow {
  id: string;
  hostname: string | null;
  ipAddress: string | null;
  ipmiAddress: string | null;
}

/**
 * The server list's default order: by IP address (the host's, else the BMC's), then by name, so
 * 10.12.13.28, .29, .30 ... follow each other. Devices without any address (a chassis) come last, by name.
 */
export function bySerial<T extends SerialRow>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      compareAddress(a.ipAddress || a.ipmiAddress, b.ipAddress || b.ipmiAddress) ||
      natural.compare(a.hostname ?? '', b.hostname ?? '') ||
      a.id.localeCompare(b.id),
  );
}
