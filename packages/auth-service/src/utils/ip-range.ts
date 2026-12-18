/**
 * Pencocokan alamat IPv4 terhadap daftar CIDR (mis. "10.0.0.0/8").
 *
 * Dipakai untuk membatasi aksi sensitif — aktivasi MFA pertama — ke jaringan
 * kantor/VPN. Alamat IPv4-mapped IPv6 ("::ffff:10.1.2.3") dinormalkan dulu;
 * alamat IPv6 murni tidak pernah dianggap cocok (gagal tertutup).
 */

interface Cidr {
  base: number;
  mask: number;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed);
  return mapped ? (mapped[1] as string) : trimmed;
}

export function parseCidrList(raw: string | undefined, fallback: string[]): Cidr[] {
  const entries = (raw ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  const source = entries.length > 0 ? entries : fallback;

  const cidrs: Cidr[] = [];
  for (const entry of source) {
    const [addr, bitsRaw] = entry.split('/');
    const base = ipv4ToInt(addr ?? '');
    const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
    if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    cidrs.push({ base: (base & mask) >>> 0, mask });
  }
  return cidrs;
}

export function isIpInCidrs(ip: string | undefined | null, cidrs: Cidr[]): boolean {
  if (!ip) return false;
  const value = ipv4ToInt(normalizeIp(ip));
  if (value === null) return false;
  return cidrs.some(({ base, mask }) => (value & mask) >>> 0 === base);
}

/** Jaringan privat RFC 1918 — LAN kantor & VPN. */
export const PRIVATE_NETWORKS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

/**
 * Apakah aktivasi MFA pertama boleh dilakukan dari alamat ini?
 * Dibaca ulang dari env tiap panggilan supaya bisa diatur tanpa build ulang
 * dan mudah diuji.
 */
export function isMfaEnrollmentNetwork(ip: string | undefined | null): boolean {
  return isIpInCidrs(ip, parseCidrList(process.env['MFA_ENROLL_ALLOWED_CIDRS'], PRIVATE_NETWORKS));
}
