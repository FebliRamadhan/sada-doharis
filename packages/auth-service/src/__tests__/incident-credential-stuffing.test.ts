import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regresi insiden credential stuffing 6 Des 2026 (203.83.47.78):
 *  1. akun internal (LDAP) yang dinonaktifkan admin tetap bisa login;
 *  2. password curian cukup untuk memasang MFA milik penyerang dari internet;
 *  3. tidak ada rem per IP di auth-service (rate limit gateway tidak dilewati
 *     di produksi), dan login gagal tidak tercatat di audit.
 */
process.env['DATABASE_URL'] ??= 'postgresql://user:pass@127.0.0.1:5432/test?schema=public';
process.env['JWT_SECRET'] ??= 'test-secret-yang-cukup-panjang-untuk-hs256';

const db = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
}));
vi.mock('../config/database.js', () => ({ prisma: { user: db } }));

const store = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  sets: new Map<string, Set<string>>(),
  ttl: new Map<string, number>(),
}));
const redis = vi.hoisted(() => ({
  get: vi.fn(async (k: string) => store.kv.get(k) ?? null),
  setex: vi.fn(async (k: string, _t: number, v: string) => void store.kv.set(k, v)),
  incr: vi.fn(async (k: string) => {
    const n = parseInt(store.kv.get(k) ?? '0', 10) + 1;
    store.kv.set(k, String(n));
    return n;
  }),
  expire: vi.fn(async (k: string, t: number) => void store.ttl.set(k, t)),
  ttl: vi.fn(async (k: string) => store.ttl.get(k) ?? -1),
  sadd: vi.fn(async (k: string, v: string) => {
    const set = store.sets.get(k) ?? new Set<string>();
    set.add(v);
    store.sets.set(k, set);
    return 1;
  }),
  scard: vi.fn(async (k: string) => store.sets.get(k)?.size ?? 0),
  del: vi.fn(async (...keys: string[]) => keys.forEach((k) => store.kv.delete(k))),
}));
vi.mock('../config/redis.js', () => ({ getRedis: () => redis }));

const ldap = vi.hoisted(() => ({
  authenticateAny: vi.fn(),
  isConfigured: vi.fn(() => true),
  isSecondaryConfigured: vi.fn(() => true),
}));
vi.mock('../services/ldap.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/ldap.service.js')>();
  return { ...actual, ldapService: ldap };
});

vi.mock('../services/pegawai.service.js', () => ({
  pegawaiService: {
    isInternalEmail: (email: string) => email.endsWith('@menpan.go.id'),
    isConfigured: () => false,
  },
}));

const audit = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('../services/audit.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/audit.service.js')>();
  return { ...actual, auditService: audit };
});

const ldapUser = {
  dn: 'uid=yudha,ou=people,dc=menpan,dc=go,dc=id',
  uid: 'yudha',
  cn: 'Yudha',
  mail: 'yudha@menpan.go.id',
  directory: 'PRIMARY' as const,
};

const existing = (isActive: boolean) => ({
  id: 'u1',
  email: 'yudha@menpan.go.id',
  lockedUntil: null,
  ldapDirectory: 'PRIMARY',
  passwordChangedAt: null,
  isActive,
});

const touchedLockout = () =>
  db.update.mock.calls.some(
    ([arg]) => (arg?.data?.failedLoginAttempts as { increment?: number })?.increment === 1
  );

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
  for (const fn of Object.values(redis)) fn.mockClear();
  store.kv.clear();
  store.sets.clear();
  store.ttl.clear();
  ldap.authenticateAny.mockReset().mockResolvedValue(ldapUser);
  audit.log.mockReset().mockResolvedValue(undefined);
  db.update.mockImplementation(async ({ data }) => ({ ...existing(true), ...data }));
  delete process.env['MFA_ENROLL_ALLOWED_CIDRS'];
  delete process.env['LOGIN_GUARD_EXEMPT_CIDRS'];
  delete process.env['MFA_REQUIRED_INTERNAL'];
});

describe('akun internal nonaktif', () => {
  it('login lewat email internal ditolak walau password LDAP benar, tanpa dihitung lockout', async () => {
    const { userService, InactiveAccountError } = await import('../services/user.service.js');
    db.findUnique.mockResolvedValue(existing(false)); // lockout pre-check
    db.findFirst.mockResolvedValue(existing(false));

    await expect(
      userService.loginWithPassword('yudha@menpan.go.id', 'benar')
    ).rejects.toBeInstanceOf(InactiveAccountError);
    expect(touchedLockout()).toBe(false);
  });

  it('login lewat username saja (loginWithLdap) juga ditolak', async () => {
    const { userService, InactiveAccountError } = await import('../services/user.service.js');
    db.findFirst
      .mockResolvedValueOnce(existing(false)) // pre-lock lookup
      .mockResolvedValueOnce(existing(false)); // find-or-create

    await expect(userService.loginWithLdap('yudha', 'benar')).rejects.toBeInstanceOf(
      InactiveAccountError
    );
  });

  it('akun aktif tetap bisa login', async () => {
    const { userService } = await import('../services/user.service.js');
    db.findFirst.mockResolvedValue(existing(true));

    await expect(userService.loginWithLdap('yudha', 'benar')).resolves.toMatchObject({
      id: 'u1',
    });
  });
});

describe('gerbang aktivasi MFA pertama', () => {
  const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });
  const internalWithoutMfa = { id: 'u1', userType: 'INTERNAL', mfaEnabled: false };

  it('dari internet: tiket setup tidak diterbitkan, 403, dan dicatat', async () => {
    const { maybeRequireMfa, MFA_ENROLLMENT_BLOCKED_MESSAGE } =
      await import('../services/login-issuer.service.js');

    await expect(
      maybeRequireMfa(res() as never, internalWithoutMfa, ['profile'], { ip: '203.83.47.78' })
    ).rejects.toMatchObject({ statusCode: 403, message: MFA_ENROLLMENT_BLOCKED_MESSAGE });
    expect(redis.setex).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'MFA_ENROLLMENT_BLOCKED', ip: '203.83.47.78' })
    );
  });

  it('dari jaringan kantor/VPN (termasuk IPv4-mapped IPv6): tiket setup diterbitkan', async () => {
    const { maybeRequireMfa, MFA_SETUP_PREFIX } =
      await import('../services/login-issuer.service.js');

    for (const ip of ['10.9.13.25', '::ffff:192.168.222.12']) {
      await expect(
        maybeRequireMfa(res() as never, internalWithoutMfa, ['profile'], { ip })
      ).resolves.toBe(true);
    }
    expect(redis.setex).toHaveBeenCalledTimes(2);
    expect(redis.setex.mock.calls[0]?.[0]).toMatch(new RegExp(`^${MFA_SETUP_PREFIX}`));
  });

  it('alamat tambahan lewat MFA_ENROLL_ALLOWED_CIDRS', async () => {
    const { maybeRequireMfa } = await import('../services/login-issuer.service.js');
    process.env['MFA_ENROLL_ALLOWED_CIDRS'] = '10.0.0.0/8,69.69.0.0/16';

    await expect(
      maybeRequireMfa(res() as never, internalWithoutMfa, ['profile'], { ip: '69.69.30.245' })
    ).resolves.toBe(true);
    await expect(
      maybeRequireMfa(res() as never, internalWithoutMfa, ['profile'], { ip: '192.168.1.1' })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('user yang sudah punya MFA tetap bisa login dari internet', async () => {
    const { maybeRequireMfa, MFA_PENDING_PREFIX } =
      await import('../services/login-issuer.service.js');

    await expect(
      maybeRequireMfa(
        res() as never,
        { id: 'u1', userType: 'INTERNAL', mfaEnabled: true },
        ['profile'],
        { ip: '182.8.7.153' }
      )
    ).resolves.toBe(true);
    expect(redis.setex.mock.calls[0]?.[0]).toMatch(new RegExp(`^${MFA_PENDING_PREFIX}`));
  });

  it('tanpa IP (tidak diketahui) gagal tertutup', async () => {
    const { maybeRequireMfa } = await import('../services/login-issuer.service.js');

    await expect(
      maybeRequireMfa(res() as never, internalWithoutMfa, ['profile'], {})
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('rem login per IP', () => {
  it('pola insiden: akun ke-6 dari satu IP dalam satu jam ditolak 429', async () => {
    const { loginGuard, LoginThrottledError } = await import('../services/login-guard.service.js');
    const ip = '203.83.47.78';
    for (const u of ['afif.nurw', 'novita.dwi', 'nilawati', 'yudha.kartika', 'ppk.yanlik']) {
      await loginGuard.check(ip, `${u}@menpan.go.id`);
    }
    await expect(loginGuard.check(ip, 'wisnu.arsanto@menpan.go.id')).rejects.toBeInstanceOf(
      LoginThrottledError
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'LOGIN_THROTTLED', ip })
    );
  });

  it('akun yang sama dengan/tanpa domain dihitung satu', async () => {
    const { loginGuard } = await import('../services/login-guard.service.js');
    for (let i = 0; i < 10; i++) {
      await loginGuard.check('182.8.7.153', i % 2 ? 'Monica.Amy@menpan.go.id' : 'monica.amy');
    }
    expect(await redis.scard('login_guard:acct:182.8.7.153')).toBe(1);
  });

  it('setelah 10 gagal dari satu IP, percobaan berikutnya ditolak; gagal dicatat di audit', async () => {
    const { loginGuard, LoginThrottledError } = await import('../services/login-guard.service.js');
    const ip = '31.59.119.241';
    for (let i = 0; i < 10; i++) await loginGuard.recordFailure(ip, `admin${i}`, 'curl');

    await expect(loginGuard.check(ip, 'admin')).rejects.toBeInstanceOf(LoginThrottledError);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'LOGIN_FAILED',
        ip,
        userAgent: 'curl',
        details: { identifier: 'admin0' },
      })
    );
  });

  it('jaringan kantor (NAT bersama) dikecualikan', async () => {
    const { loginGuard } = await import('../services/login-guard.service.js');
    for (let i = 0; i < 20; i++) {
      await loginGuard.recordFailure('10.9.13.25', `user${i}`);
      await loginGuard.check('10.9.13.25', `user${i}`);
    }
    const ipCounters = redis.incr.mock.calls.filter(([k]) => k.startsWith('login_guard:fail:'));
    expect(ipCounters).toHaveLength(0);
    // LOGIN_FAILED tetap dicatat untuk jaringan kantor.
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'LOGIN_FAILED' }));
  });
});

describe('batas 5x salah password per akun', () => {
  it('salah ke-5 mengunci akun; percobaan ke-6 ditolak 429 walau dari jaringan kantor', async () => {
    const { loginGuard, AccountTemporarilyLockedError } =
      await import('../services/login-guard.service.js');
    for (let i = 0; i < 4; i++) {
      await loginGuard.check('10.9.13.25', 'budi@menpan.go.id');
      await loginGuard.recordFailure('10.9.13.25', 'budi@menpan.go.id');
    }
    await expect(loginGuard.check('10.9.13.25', 'budi')).resolves.toBeUndefined();
    await loginGuard.recordFailure('10.9.13.25', 'budi');

    await expect(loginGuard.check('10.9.13.25', 'BUDI@menpan.go.id')).rejects.toBeInstanceOf(
      AccountTemporarilyLockedError
    );
    // IP lain pun tidak bisa melanjutkan tebakan untuk akun ini.
    await expect(loginGuard.check('182.8.7.153', 'budi')).rejects.toMatchObject({
      statusCode: 429,
      message: expect.stringContaining('5x salah kata sandi'),
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ACCOUNT_LOCKED',
        details: expect.objectContaining({ identifier: 'budi', attempts: 5 }),
      })
    );
  });

  it('berlaku untuk akun yang belum punya baris di DB SSO (tidak menyentuh DB)', async () => {
    const { loginGuard } = await import('../services/login-guard.service.js');
    for (let i = 0; i < 5; i++) await loginGuard.recordFailure('182.8.7.153', 'akun.baru');

    await expect(loginGuard.check('182.8.7.153', 'akun.baru')).rejects.toMatchObject({
      statusCode: 429,
    });
    expect(db.findUnique).not.toHaveBeenCalled();
    expect(db.findFirst).not.toHaveBeenCalled();
  });

  it('login berhasil mengulang hitungan dari nol', async () => {
    const { loginGuard } = await import('../services/login-guard.service.js');
    for (let i = 0; i < 4; i++) await loginGuard.recordFailure('10.9.13.25', 'citra');
    await loginGuard.recordSuccess('citra@menpan.go.id');
    for (let i = 0; i < 4; i++) await loginGuard.recordFailure('10.9.13.25', 'citra');

    await expect(loginGuard.check('10.9.13.25', 'citra')).resolves.toBeUndefined();
  });

  it('MAX_FAILED_LOGIN_ATTEMPTS bisa diatur', async () => {
    const { loginGuard } = await import('../services/login-guard.service.js');
    process.env['MAX_FAILED_LOGIN_ATTEMPTS'] = '3';
    try {
      for (let i = 0; i < 3; i++) await loginGuard.recordFailure('10.9.13.25', 'dewi');
      await expect(loginGuard.check('10.9.13.25', 'dewi')).rejects.toMatchObject({
        message: expect.stringContaining('3x salah kata sandi'),
      });
    } finally {
      delete process.env['MAX_FAILED_LOGIN_ATTEMPTS'];
    }
  });
});

describe('ip-range', () => {
  it('mencocokkan CIDR dan menolak input aneh', async () => {
    const { isIpInCidrs, parseCidrList } = await import('../utils/ip-range.js');
    const cidrs = parseCidrList('10.0.0.0/8, 172.16.0.0/12 ,bukan-ip,1.2.3.4/40', []);

    expect(cidrs).toHaveLength(2);
    expect(isIpInCidrs('10.255.0.1', cidrs)).toBe(true);
    expect(isIpInCidrs('172.31.255.255', cidrs)).toBe(true);
    expect(isIpInCidrs('172.32.0.1', cidrs)).toBe(false);
    expect(isIpInCidrs('2001:db8::1', cidrs)).toBe(false);
    expect(isIpInCidrs('10.0.0.256', cidrs)).toBe(false);
    expect(isIpInCidrs(undefined, cidrs)).toBe(false);
  });
});
