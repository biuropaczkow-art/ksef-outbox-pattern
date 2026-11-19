jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => ({
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    on: jest.fn(),
    quit: jest.fn().mockResolvedValue('OK'),
    disconnect: jest.fn(),
  }));
});

jest.mock('../src/db/pool', () => ({
  query: jest.fn(),
  pool: {
    query: jest.fn(),
    end: jest.fn().mockResolvedValue(undefined)
  }
}));

import crypto from 'crypto';
import { ApiKeyService } from '../src/services/api-key.service';
import { query } from '../src/db/pool';
import { redis } from '../src/services/idempotency.service';
import { startServer, stopServer } from '../src/server';
import { edoreczeniaService } from '../src/services/edoreczenia.service';

describe('ApiKeyService (W-05 ChatGPT Actions & API Keys)', () => {
  let apiKeyService: ApiKeyService;
  const mockedQuery = query as jest.MockedFunction<typeof query>;
  const mockedRedis = redis as jest.Mocked<typeof redis>;

  const mockUserRow = {
    id: 'user-uuid-1111-2222-3333-444444444444',
    email: 'admin@biuroadmin.online',
    name: 'Jarosław Konik',
    role: 'ADMIN',
    provider: 'chatgpt',
    provider_id: null,
    nip: '7532190370',
    company_name: 'Biuro Rachunkowe Jarosław Konik',
    created_at: new Date('2026-01-01T10:00:00Z'),
    updated_at: new Date('2026-01-01T10:00:00Z'),
    last_login_at: new Date('2026-01-01T10:00:00Z')
  };

  beforeEach(() => {
    jest.clearAllMocks();
    apiKeyService = new ApiKeyService();
  });

  describe('generateApiKey', () => {
    it('powinien wygenerować klucz ba_live_..., obliczyć SHA-256 i zapisać w DB oraz Redis', async () => {
      // 1. Mock pobrania użytkownika
      mockedQuery.mockResolvedValueOnce({
        rows: [mockUserRow],
        rowCount: 1,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      // 2. Mock wstawienia do api_keys
      const mockKeyRow = {
        id: 'key-uuid-1234',
        user_id: mockUserRow.id,
        key_prefix: 'ba_live_12345678...',
        key_hash: 'mocked_hash_sha256',
        name: 'Klucz ChatGPT Actions',
        scopes: ['invoices:read', 'invoices:write'],
        created_at: new Date(),
        expires_at: null,
        revoked_at: null,
        last_used_at: null
      };

      mockedQuery.mockResolvedValueOnce({
        rows: [mockKeyRow],
        rowCount: 1,
        command: 'INSERT',
        oid: 0,
        fields: []
      });

      mockedRedis.set.mockResolvedValueOnce('OK');

      const result = await apiKeyService.generateApiKey(
        mockUserRow.id,
        'Klucz ChatGPT Actions',
        ['invoices:read', 'invoices:write']
      );

      // Weryfikacja formatu klucza
      expect(result.apiKey).toMatch(/^ba_live_[a-f0-9]{64}$/);
      expect(result.keyPrefix).toBe(`${result.apiKey.substring(0, 16)}...`);
      expect(result.name).toBe('Klucz ChatGPT Actions');
      expect(result.scopes).toEqual(['invoices:read', 'invoices:write']);
      expect(result.expiresAt).toBeNull();

      // Weryfikacja zapytań SQL
      expect(mockedQuery).toHaveBeenCalledTimes(2);
      expect(mockedQuery.mock.calls[0][0]).toContain('SELECT * FROM users');
      expect(mockedQuery.mock.calls[1][0]).toContain('INSERT INTO api_keys');

      // Weryfikacja zapisu w Redis
      const calculatedHash = crypto.createHash('sha256').update(result.apiKey).digest('hex');
      expect(mockedRedis.set).toHaveBeenCalledTimes(1);
      expect(mockedRedis.set).toHaveBeenCalledWith(
        `apikey:${calculatedHash}`,
        expect.stringContaining('Klucz ChatGPT Actions'),
        'EX',
        30 * 24 * 60 * 60
      );
    });

    it('powinien poprawnie ustawić datę wygaśnięcia expiresInDays', async () => {
      mockedQuery.mockResolvedValueOnce({
        rows: [mockUserRow],
        rowCount: 1,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      const mockExpiresAt = new Date(Date.now() + 30 * 86400 * 1000);
      mockedQuery.mockResolvedValueOnce({
        rows: [{
          id: 'key-uuid-expires',
          user_id: mockUserRow.id,
          key_prefix: 'ba_live_abcdef12...',
          key_hash: 'hash',
          name: 'Klucz Tymczasowy',
          scopes: ['invoices:read'],
          created_at: new Date(),
          expires_at: mockExpiresAt,
          revoked_at: null,
          last_used_at: null
        }],
        rowCount: 1,
        command: 'INSERT',
        oid: 0,
        fields: []
      });

      mockedRedis.set.mockResolvedValueOnce('OK');

      const result = await apiKeyService.generateApiKey(
        mockUserRow.id,
        'Klucz Tymczasowy',
        ['invoices:read'],
        30
      );

      expect(result.expiresAt).toBeInstanceOf(Date);
      expect(result.expiresAt?.getTime()).toBeGreaterThan(Date.now());
      expect(mockedRedis.set).toHaveBeenCalled();
    });

    it('powinien rzucić błąd jeśli użytkownik nie istnieje', async () => {
      mockedQuery.mockResolvedValueOnce({
        rows: [],
        rowCount: 0,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      await expect(
        apiKeyService.generateApiKey('non-existent-user', 'Test Key', ['all'])
      ).rejects.toThrow('Użytkownik o ID non-existent-user nie istnieje');
    });

    it('powinien rzucić błąd jeśli nazwa klucza jest pusta', async () => {
      await expect(
        apiKeyService.generateApiKey(mockUserRow.id, '   ', ['all'])
      ).rejects.toThrow('Nazwa klucza API jest wymagana');
    });
  });

  describe('validateApiKey', () => {
    const rawKey = 'ba_live_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');

    it('powinien natychmiast zweryfikować klucz z cache Redis (cache hit)', async () => {
      const cachedData = {
        id: 'key-uuid-redis',
        userId: mockUserRow.id,
        name: 'Klucz Redis Cache',
        keyPrefix: 'ba_live_01234567...',
        scopes: ['invoices:read', 'ksef:status'],
        expiresAt: null,
        user: mockUserRow
      };

      mockedRedis.get.mockResolvedValueOnce(JSON.stringify(cachedData));
      mockedQuery.mockResolvedValueOnce({ rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] });

      const validatedUser = await apiKeyService.validateApiKey(rawKey, 'invoices:read');

      expect(validatedUser).not.toBeNull();
      expect(validatedUser?.id).toBe(mockUserRow.id);
      expect(validatedUser?.apiKeyId).toBe('key-uuid-redis');
      expect(validatedUser?.scopes).toEqual(['invoices:read', 'ksef:status']);

      // Sprawdzenie, że zapytanie SELECT z bazy nie było potrzebne
      expect(mockedRedis.get).toHaveBeenCalledWith(`apikey:${keyHash}`);
      expect(mockedQuery).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE api_keys SET last_used_at'),
        ['key-uuid-redis']
      );
    });

    it('powinien odpytać bazę PostgreSQL przy braku wpisu w Redis (cache miss) i odświeżyć cache', async () => {
      mockedRedis.get.mockResolvedValueOnce(null);

      const mockDbRow = {
        id: 'key-uuid-pg',
        user_id: mockUserRow.id,
        key_prefix: 'ba_live_01234567...',
        key_hash: keyHash,
        name: 'Klucz PostgreSQL',
        scopes: ['invoices:write'],
        created_at: new Date('2026-02-01T12:00:00Z'),
        expires_at: null,
        revoked_at: null,
        last_used_at: null,
        u_id: mockUserRow.id,
        u_email: mockUserRow.email,
        u_name: mockUserRow.name,
        u_role: mockUserRow.role,
        u_provider: mockUserRow.provider,
        u_provider_id: mockUserRow.provider_id,
        u_nip: mockUserRow.nip,
        u_company_name: mockUserRow.company_name,
        u_created_at: mockUserRow.created_at,
        u_updated_at: mockUserRow.updated_at,
        u_last_login_at: mockUserRow.last_login_at
      };

      mockedQuery.mockResolvedValueOnce({
        rows: [mockDbRow],
        rowCount: 1,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      mockedRedis.set.mockResolvedValueOnce('OK');

      const validatedUser = await apiKeyService.validateApiKey(rawKey, 'invoices:write');

      expect(validatedUser).not.toBeNull();
      expect(validatedUser?.email).toBe('admin@biuroadmin.online');
      expect(validatedUser?.apiKeyId).toBe('key-uuid-pg');

      // Sprawdzenie zapisu do Redis po pobraniu z DB
      expect(mockedRedis.set).toHaveBeenCalledWith(
        `apikey:${keyHash}`,
        expect.stringContaining('key-uuid-pg'),
        'EX',
        30 * 24 * 60 * 60
      );
    });

    it('powinien zezwolić na dostęp jeśli klucz posiada uprawnienie "all"', async () => {
      const cachedData = {
        id: 'key-all-scopes',
        userId: mockUserRow.id,
        name: 'Super Key',
        keyPrefix: 'ba_live_01234567...',
        scopes: ['all'],
        expiresAt: null,
        user: mockUserRow
      };

      mockedRedis.get.mockResolvedValueOnce(JSON.stringify(cachedData));

      const validatedUser = await apiKeyService.validateApiKey(rawKey, 'edoreczenia:read');
      expect(validatedUser).not.toBeNull();
    });

    it('powinien zezwolić na odczyt faktur jeśli klucz posiada uprawnienie "invoices:write"', async () => {
      const cachedData = {
        id: 'key-write-scope',
        userId: mockUserRow.id,
        name: 'Write Key',
        keyPrefix: 'ba_live_01234567...',
        scopes: ['invoices:write'],
        expiresAt: null,
        user: mockUserRow
      };

      mockedRedis.get.mockResolvedValueOnce(JSON.stringify(cachedData));

      // invoices:write implikuje invoices:read
      const validatedUser = await apiKeyService.validateApiKey(rawKey, 'invoices:read');
      expect(validatedUser).not.toBeNull();
    });

    it('powinien odrzucić klucz, który nie posiada wymaganego zakresu (brak scope)', async () => {
      const cachedData = {
        id: 'key-insufficient-scope',
        userId: mockUserRow.id,
        name: 'Read Only Key',
        keyPrefix: 'ba_live_01234567...',
        scopes: ['invoices:read'],
        expiresAt: null,
        user: mockUserRow
      };

      mockedRedis.get.mockResolvedValueOnce(JSON.stringify(cachedData));

      const validatedUser = await apiKeyService.validateApiKey(rawKey, 'invoices:write');
      expect(validatedUser).toBeNull();
    });

    it('powinien odrzucić wygasły klucz z Redis cache', async () => {
      const expiredData = {
        id: 'key-expired',
        userId: mockUserRow.id,
        name: 'Expired Key',
        keyPrefix: 'ba_live_01234567...',
        scopes: ['all'],
        expiresAt: new Date(Date.now() - 3600 * 1000).toISOString(),
        user: mockUserRow
      };

      mockedRedis.get.mockResolvedValueOnce(JSON.stringify(expiredData));

      const validatedUser = await apiKeyService.validateApiKey(rawKey);
      expect(validatedUser).toBeNull();
    });

    it('powinien zwrócić null dla nieznanego lub odwołanego klucza (brak w DB)', async () => {
      mockedRedis.get.mockResolvedValueOnce(null);
      mockedQuery.mockResolvedValueOnce({
        rows: [],
        rowCount: 0,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      const validatedUser = await apiKeyService.validateApiKey(rawKey);
      expect(validatedUser).toBeNull();
    });

    it('powinien zwrócić null dla niepoprawnego formatu klucza (brak prefixu ba_)', async () => {
      const result = await apiKeyService.validateApiKey('invalid_prefix_key_12345');
      expect(result).toBeNull();
      expect(mockedRedis.get).not.toHaveBeenCalled();
      expect(mockedQuery).not.toHaveBeenCalled();
    });
  });

  describe('listApiKeys', () => {
    it('powinien zwrócić listę kluczy użytkownika z wyliczonym statusem', async () => {
      const now = new Date();
      const yesterday = new Date(Date.now() - 86400 * 1000);
      const tomorrow = new Date(Date.now() + 86400 * 1000);

      mockedQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'key-1',
            user_id: mockUserRow.id,
            key_prefix: 'ba_live_11111111...',
            name: 'Aktywny klucz',
            scopes: ['invoices:read'],
            created_at: now,
            expires_at: tomorrow,
            revoked_at: null,
            last_used_at: now
          },
          {
            id: 'key-2',
            user_id: mockUserRow.id,
            key_prefix: 'ba_live_22222222...',
            name: 'Odwołany klucz',
            scopes: ['all'],
            created_at: yesterday,
            expires_at: tomorrow,
            revoked_at: now,
            last_used_at: null
          },
          {
            id: 'key-3',
            user_id: mockUserRow.id,
            key_prefix: 'ba_live_33333333...',
            name: 'Wygasły klucz',
            scopes: ['ksef:status'],
            created_at: yesterday,
            expires_at: yesterday,
            revoked_at: null,
            last_used_at: null
          }
        ],
        rowCount: 3,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      const keys = await apiKeyService.listApiKeys(mockUserRow.id);

      expect(keys).toHaveLength(3);
      expect(keys[0].status).toBe('active');
      expect(keys[1].status).toBe('revoked');
      expect(keys[2].status).toBe('expired');
      expect((keys[0] as any).keyHash).toBeUndefined();
    });
  });

  describe('revokeApiKey', () => {
    it('powinien odwołać klucz w DB i usunąć go z cache Redis', async () => {
      const apiKeyId = 'key-uuid-to-revoke';
      const keyHash = 'sample_hash_to_delete_from_redis';

      mockedQuery.mockResolvedValueOnce({
        rows: [{ key_hash: keyHash }],
        rowCount: 1,
        command: 'UPDATE',
        oid: 0,
        fields: []
      });

      mockedRedis.del.mockResolvedValueOnce(1);

      const success = await apiKeyService.revokeApiKey(mockUserRow.id, apiKeyId);

      expect(success).toBe(true);
      expect(mockedQuery).toHaveBeenCalledWith(
        expect.stringContaining('revoked_at = NOW()'),
        [apiKeyId, mockUserRow.id]
      );
      expect(mockedRedis.del).toHaveBeenCalledWith(`apikey:${keyHash}`);
    });

    it('powinien zwrócić false jeśli klucz nie został znaleziony lub był już odwołany', async () => {
      mockedQuery.mockResolvedValueOnce({
        rows: [],
        rowCount: 0,
        command: 'UPDATE',
        oid: 0,
        fields: []
      });

      const success = await apiKeyService.revokeApiKey(mockUserRow.id, 'non-existent-key');

      expect(success).toBe(false);
      expect(mockedRedis.del).not.toHaveBeenCalled();
    });
  });

  describe('REST API & Middleware Integration Tests', () => {
    const TEST_PORT = 3096;
    const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
    const validSessionToken = 'valid_session_token_12345';
    const validApiKey = 'ba_live_abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const validKeyHash = crypto.createHash('sha256').update(validApiKey).digest('hex');

    beforeAll(async () => {
      await startServer(TEST_PORT);
    });

    afterAll(async () => {
      await stopServer();
    });

    describe('POST /api/auth/api-keys', () => {
      it('powinien odrzucić zapytanie bez aktywnej sesji (401)', async () => {
        const res = await fetch(`${BASE_URL}/api/auth/api-keys`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Test Key' })
        });

        expect(res.status).toBe(401);
        const data = await res.json() as any;
        expect(data.success).toBe(false);
      });

      it('powinien utworzyć klucz API dla zalogowanego użytkownika (201)', async () => {
        // Mock sesji w Redis
        mockedRedis.get.mockImplementation(async (key: string) => {
          if (key === `session:${validSessionToken}`) {
            return JSON.stringify({
              id: 'sess-1',
              userId: mockUserRow.id,
              sessionToken: validSessionToken,
              expiresAt: new Date(Date.now() + 86400 * 1000).toISOString(),
              user: mockUserRow
            });
          }
          return null;
        });

        // Mock pobrania usera i zapisu klucza w bazie
        mockedQuery
          .mockResolvedValueOnce({ rows: [mockUserRow], rowCount: 1, command: 'SELECT', oid: 0, fields: [] })
          .mockResolvedValueOnce({
            rows: [{
              id: 'key-new-1',
              user_id: mockUserRow.id,
              key_prefix: 'ba_live_1234...',
              key_hash: 'hash',
              name: 'Nowy Klucz ChatGPT',
              scopes: ['invoices:read'],
              created_at: new Date(),
              expires_at: null,
              revoked_at: null,
              last_used_at: null
            }],
            rowCount: 1,
            command: 'INSERT',
            oid: 0,
            fields: []
          });

        const res = await fetch(`${BASE_URL}/api/auth/api-keys`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${validSessionToken}`
          },
          body: JSON.stringify({
            name: 'Nowy Klucz ChatGPT',
            scopes: ['invoices:read']
          })
        });

        expect(res.status).toBe(201);
        const data = await res.json() as any;
        expect(data.success).toBe(true);
        expect(data.apiKey.apiKey).toMatch(/^ba_live_/);
        expect(data.apiKey.name).toBe('Nowy Klucz ChatGPT');
      });
    });

    describe('GET /api/auth/api-keys', () => {
      it('powinien zwrócić listę kluczy użytkownika z sesją (200)', async () => {
        mockedRedis.get.mockImplementation(async (key: string) => {
          if (key === `session:${validSessionToken}`) {
            return JSON.stringify({
              id: 'sess-1',
              userId: mockUserRow.id,
              sessionToken: validSessionToken,
              expiresAt: new Date(Date.now() + 86400 * 1000).toISOString(),
              user: mockUserRow
            });
          }
          return null;
        });

        mockedQuery.mockResolvedValueOnce({
          rows: [{
            id: 'key-list-1',
            user_id: mockUserRow.id,
            key_prefix: 'ba_live_abcd...',
            name: 'Klucz Główny',
            scopes: ['all'],
            created_at: new Date(),
            expires_at: null,
            revoked_at: null,
            last_used_at: null
          }],
          rowCount: 1,
          command: 'SELECT',
          oid: 0,
          fields: []
        });

        const res = await fetch(`${BASE_URL}/api/auth/api-keys`, {
          headers: {
            'Authorization': `Bearer ${validSessionToken}`
          }
        });

        expect(res.status).toBe(200);
        const data = await res.json() as any;
        expect(data.success).toBe(true);
        expect(data.count).toBe(1);
        expect(data.apiKeys[0].name).toBe('Klucz Główny');
        expect(data.apiKeys[0].status).toBe('active');
      });
    });

    describe('DELETE /api/auth/api-keys/:id', () => {
      it('powinien odwołać klucz API dla zalogowanego użytkownika (200)', async () => {
        mockedRedis.get.mockImplementation(async (key: string) => {
          if (key === `session:${validSessionToken}`) {
            return JSON.stringify({
              id: 'sess-1',
              userId: mockUserRow.id,
              sessionToken: validSessionToken,
              expiresAt: new Date(Date.now() + 86400 * 1000).toISOString(),
              user: mockUserRow
            });
          }
          return null;
        });

        mockedQuery.mockResolvedValueOnce({
          rows: [{ key_hash: 'hash-to-revoke' }],
          rowCount: 1,
          command: 'UPDATE',
          oid: 0,
          fields: []
        });

        const res = await fetch(`${BASE_URL}/api/auth/api-keys/key-to-delete-123`, {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${validSessionToken}`
          }
        });

        expect(res.status).toBe(200);
        const data = await res.json() as any;
        expect(data.success).toBe(true);
        expect(data.revoked).toBe(true);
        expect(data.id).toBe('key-to-delete-123');
      });
    });

    describe('Middleware weryfikacji nagłówków x-api-key i Bearer ba_...', () => {
      it('powinien zablokować zapytanie z nieprawidłowym kluczem API (401)', async () => {
        mockedRedis.get.mockResolvedValueOnce(null);
        mockedQuery.mockResolvedValueOnce({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] });

        const res = await fetch(`${BASE_URL}/api/outbox/stats`, {
          headers: {
            'x-api-key': 'ba_live_invalid_key_value'
          }
        });

        expect(res.status).toBe(401);
        const data = await res.json() as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain('Nieprawidłowy, odwołany lub wygasły klucz API');
      });

      it('powinien zablokować zapytanie z poprawnym kluczem, ale bez wymaganego zakresu (403)', async () => {
        // Klucz posiada uprawnienie 'invoices:read', a endpoint /api/outbox/stats wymaga 'ksef:status'
        const cachedKeyData = {
          id: 'key-only-invoices',
          userId: mockUserRow.id,
          name: 'Klucz Tylko Faktury',
          keyPrefix: 'ba_live_abcdef01...',
          scopes: ['invoices:read'],
          expiresAt: null,
          user: mockUserRow
        };

        mockedRedis.get.mockResolvedValue(JSON.stringify(cachedKeyData));

        const res = await fetch(`${BASE_URL}/api/outbox/stats`, {
          headers: {
            'Authorization': `Bearer ${validApiKey}`
          }
        });

        expect(res.status).toBe(403);
        const data = await res.json() as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain('Brak wymaganego uprawnienia dla klucza API');
      });

      it('powinien zezwolić na dostęp do /api/outbox/stats przy poprawnym scope ksef:status (200)', async () => {
        const cachedKeyData = {
          id: 'key-with-status-scope',
          userId: mockUserRow.id,
          name: 'Klucz ze Statusem KSeF',
          keyPrefix: 'ba_live_abcdef01...',
          scopes: ['ksef:status'],
          expiresAt: null,
          user: mockUserRow
        };

        mockedRedis.get.mockResolvedValue(JSON.stringify(cachedKeyData));
        mockedQuery.mockResolvedValue({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] });

        const res = await fetch(`${BASE_URL}/api/outbox/stats`, {
          headers: {
            'x-api-key': validApiKey
          }
        });

        expect(res.status).toBe(200);
        const data = await res.json() as any;
        expect(data.success).toBe(true);
        expect(data.stats).toBeDefined();
      });

      it('powinien zezwolić na dostęp do /api/edoreczenia przy kluczu z uprawnieniem "all" (200)', async () => {
        const cachedKeyData = {
          id: 'key-all-admin',
          userId: mockUserRow.id,
          name: 'Klucz All',
          keyPrefix: 'ba_live_abcdef01...',
          scopes: ['all'],
          expiresAt: null,
          user: mockUserRow
        };

        mockedRedis.get.mockResolvedValue(JSON.stringify(cachedKeyData));

        const res = await fetch(`${BASE_URL}/api/edoreczenia`, {
          headers: {
            'Authorization': `Bearer ${validApiKey}`
          }
        });

        expect(res.status).toBe(200);
        const data = await res.json() as any;
        expect(data.success).toBe(true);
        expect(data.messages).toBeDefined();
      });
    });
  });
});
