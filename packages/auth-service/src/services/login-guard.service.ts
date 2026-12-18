import { AppError, ErrorCodes, createLogger } from '@sada/shared';
import { getRedis } from '../config/redis.js';
import { auditService, AUDIT_ACTIONS } from './audit.service.js';
import { isIpInCidrs, parseCidrList, PRIVATE_NETWORKS } from '../utils/ip-range.js';

const logger = createLogger('login-guard');

/**
 * Rem brute force & credential stuffing, di auth-service sendiri.
 *
 * Batas salah password per akun (MAX_FAILED_LOGIN_ATTEMPTS, default 5, kunci
 * LOGIN_LOCKOUT_MINUTES) disimpan di Redis per identitas login, sehingga
 * berlaku juga untuk akun LDAP yang belum punya baris di DB SSO — lockout di
 * user.service hanya mengenal akun yang sudah pernah login. Berlaku dari
 * jaringan mana pun, termasuk kantor.
 *
 * Rate limit gateway tidak berlaku di produksi: nginx auth-ui mem-proxy /api/
 * langsung ke service ini. Lockout per akun juga tidak menolong, karena
 * credential stuffing mencoba tiap akun sekali saja (insiden 6 Des 2026: enam
 * akun dalam satu detik dari satu IP). Dua rem dipasang:
 *  - gagal login per IP   (LOGIN_IP_MAX_FAILURES dalam LOGIN_IP_WINDOW_SECONDS)
 *  - akun berbeda per IP  (LOGIN_IP_MAX_ACCOUNTS dalam LOGIN_IP_ACCOUNT_WINDOW_SECONDS)
 * Jaringan kantor/VPN (LOGIN_GUARD_EXEMPT_CIDRS, default RFC 1918) dikecualikan
 * karena banyak pegawai berbagi satu alamat NAT.
 */

const THROTTLED_MESSAGE = 'Terlalu banyak percobaan masuk dari jaringan Anda. Coba lagi nanti.';

function envInt(name: string, fallback: number): number {
  const value = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function settings() {
  return {
    maxAccountFailures: envInt('MAX_FAILED_LOGIN_ATTEMPTS', 5),
    accountLockSeconds: envInt('LOGIN_LOCKOUT_MINUTES', 15) * 60,
    maxFailures: envInt('LOGIN_IP_MAX_FAILURES', 10),
    failureWindow: envInt('LOGIN_IP_WINDOW_SECONDS', 900),
    maxAccounts: envInt('LOGIN_IP_MAX_ACCOUNTS', 5),
    accountWindow: envInt('LOGIN_IP_ACCOUNT_WINDOW_SECONDS', 3600),
    exempt: parseCidrList(process.env['LOGIN_GUARD_EXEMPT_CIDRS'], PRIVATE_NETWORKS),
  };
}

export class LoginThrottledError extends AppError {
  constructor() {
    super(ErrorCodes.RATE_LIMIT_EXCEEDED, THROTTLED_MESSAGE, 429);
  }
}

export class AccountTemporarilyLockedError extends AppError {
  constructor(maxFailures: number, minutesLeft: number) {
    super(
      ErrorCodes.RATE_LIMIT_EXCEEDED,
      `Akun dikunci sementara karena ${maxFailures}x salah kata sandi. Coba lagi dalam ${minutesLeft} menit.`,
      429
    );
  }
}

const failKey = (ip: string) => `login_guard:fail:${ip}`;
const accountFailKey = (id: string) => `login_guard:idfail:${id}`;
const accountsKey = (ip: string) => `login_guard:acct:${ip}`;

function normalizeIdentifier(identifier: string): string {
  return identifier.trim().toLowerCase().replace(/@.*$/, '');
}

export const loginGuard = {
  /**
   * Panggil sebelum memeriksa password. Melempar LoginThrottledError bila IP
   * ini sudah melewati batas; mencatat akun yang dicoba dari IP ini.
   */
  async check(ip: string | undefined, identifier: string, userAgent?: string): Promise<void> {
    const cfg = settings();
    const redis = getRedis();
    const id = normalizeIdentifier(identifier);

    const accountFailures = parseInt((await redis.get(accountFailKey(id))) ?? '0', 10);
    if (accountFailures >= cfg.maxAccountFailures) {
      const ttl = await redis.ttl(accountFailKey(id));
      const minutesLeft = Math.max(1, Math.ceil((ttl > 0 ? ttl : cfg.accountLockSeconds) / 60));
      throw new AccountTemporarilyLockedError(cfg.maxAccountFailures, minutesLeft);
    }

    if (!ip) return;
    if (isIpInCidrs(ip, cfg.exempt)) return;

    const failures = parseInt((await redis.get(failKey(ip))) ?? '0', 10);
    if (failures >= cfg.maxFailures) {
      throw new LoginThrottledError();
    }

    const key = accountsKey(ip);
    await redis.sadd(key, normalizeIdentifier(identifier));
    const ttl = await redis.ttl(key);
    if (ttl < 0) await redis.expire(key, cfg.accountWindow);
    const accounts = await redis.scard(key);
    if (accounts > cfg.maxAccounts) {
      logger.warn('Login throttled: too many accounts from one IP', { ip, accounts });
      void auditService.log({
        action: AUDIT_ACTIONS.LOGIN_THROTTLED,
        ip,
        userAgent,
        details: { accounts, identifier: normalizeIdentifier(identifier) },
      });
      throw new LoginThrottledError();
    }
  },

  /** Catat login gagal: hitungan per IP + jejak audit (siapa, dari mana). */
  async recordFailure(
    ip: string | undefined,
    identifier: string,
    userAgent?: string,
    userId?: string
  ): Promise<void> {
    void auditService.log({
      action: AUDIT_ACTIONS.LOGIN_FAILED,
      userId,
      ip,
      userAgent,
      details: { identifier: normalizeIdentifier(identifier) },
    });

    const cfg = settings();
    const redis = getRedis();
    const id = normalizeIdentifier(identifier);

    const accountFailures = await redis.incr(accountFailKey(id));
    if (accountFailures === 1) await redis.expire(accountFailKey(id), cfg.accountLockSeconds);
    if (accountFailures === cfg.maxAccountFailures) {
      logger.warn('Account temporarily locked after failed logins', { identifier: id, ip });
      void auditService.log({
        action: AUDIT_ACTIONS.ACCOUNT_LOCKED,
        userId,
        ip,
        userAgent,
        details: {
          identifier: id,
          attempts: accountFailures,
          lockoutSeconds: cfg.accountLockSeconds,
        },
      });
    }

    if (!ip) return;
    if (isIpInCidrs(ip, cfg.exempt)) return;

    const count = await redis.incr(failKey(ip));
    if (count === 1) await redis.expire(failKey(ip), cfg.failureWindow);
  },

  /** Login berhasil: hitungan salah password akun ini dimulai dari nol lagi. */
  async recordSuccess(identifier: string): Promise<void> {
    await getRedis().del(accountFailKey(normalizeIdentifier(identifier)));
  },
};
