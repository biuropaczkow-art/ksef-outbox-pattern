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

import { AuthSessionService } from '../src/services/auth-session.service';
import { query } from '../src/db/pool';
import { redis } from '../src/services/idempotency.service';

describe('AuthSessionService (W-04 RBAC & Sessions)', () => {
  let authService: AuthSessionService;
  const mockedQuery = query as jest.MockedFunction<typeof query>;
  const mockedRedis = redis as jest.Mocked<typeof redis>;

  beforeEach(() => {
    jest.clearAllMocks();
    authService = new AuthSessionService(['custom-admin@biuroadmin.online']);
  });

  describe('upsertUser', () => {
    it('powinien utworzyć standardowego klienta z rolą CLIENT', async () => {
      const mockUserRow = {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'klient@firma.pl',
        name: 'Jan Kowalski',
        role: 'CLIENT',
        provider: 'google',
        provider_id: 'sub_12345',
        nip: '1234567890',
        company_name: 'Firma Testowa',
        created_at: new Date(),
        updated_at: new Date(),
        last_login_at: new Date()
      };

      mockedQuery.mockResolvedValueOnce({
        rows: [mockUserRow],
        rowCount: 1,
        command: 'INSERT',
        oid: 0,
        fields: []
      });

      const user = await authService.upsertUser({
        email: 'klient@firma.pl',
        name: 'Jan Kowalski',
        provider: 'google',
        providerId: 'sub_12345',
        nip: '1234567890',
        companyName: 'Firma Testowa'
      });

      expect(user.email).toBe('klient@firma.pl');
      expect(user.role).toBe('CLIENT');
      expect(mockedQuery).toHaveBeenCalledTimes(1);
      expect(mockedQuery.mock.calls[0][1]![2]).toBe('CLIENT');
    });

    it('powinien nadać rolę ADMIN dla adresu z listy uprzywilejowanej', async () => {
      const mockAdminRow = {
        id: '22222222-2222-2222-2222-222222222222',
        email: 'admin@biuroadmin.online',
        name: 'Jarosław Konik',
        role: 'ADMIN',
        provider: 'chatgpt',
        provider_id: null,
        nip: '7532190370',
        company_name: 'Biuro Rachunkowe Jarosław Konik',
        created_at: new Date(),
        updated_at: new Date(),
        last_login_at: new Date()
      };

      mockedQuery.mockResolvedValueOnce({
        rows: [mockAdminRow],
        rowCount: 1,
        command: 'INSERT',
        oid: 0,
        fields: []
      });

      const admin = await authService.upsertUser({
        email: 'admin@biuroadmin.online',
        name: 'Jarosław Konik',
        provider: 'chatgpt'
      });

      expect(admin.role).toBe('ADMIN');
      expect(mockedQuery.mock.calls[0][1]![2]).toBe('ADMIN');
    });
  });

  describe('createSession i validateSession', () => {
    it('powinien wygenerować bezpieczny token i zapisać sesję w DB i Redis', async () => {
      const mockSessionRow = {
        id: '33333333-3333-3333-3333-333333333333',
        user_id: '11111111-1111-1111-1111-111111111111',
        session_token: 'deadbeef1234567890abcdef',
        expires_at: new Date(Date.now() + 7 * 86400 * 1000),
        user_agent: 'Mozilla/5.0',
        ip_address: '1.2.3.4',
        created_at: new Date()
      };

      const mockUserRow = {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'klient@firma.pl',
        name: 'Jan Kowalski',
        role: 'CLIENT',
        provider: 'google',
        provider_id: null,
        nip: null,
        company_name: null,
        created_at: new Date(),
        updated_at: new Date(),
        last_login_at: new Date()
      };

      mockedQuery.mockResolvedValueOnce({
        rows: [mockSessionRow],
        rowCount: 1,
        command: 'INSERT',
        oid: 0,
        fields: []
      });

      mockedQuery.mockResolvedValueOnce({
        rows: [mockUserRow],
        rowCount: 1,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      mockedRedis.set.mockResolvedValueOnce('OK');

      const session = await authService.createSession('11111111-1111-1111-1111-111111111111', {
        userAgent: 'Mozilla/5.0',
        ipAddress: '1.2.3.4',
        ttlDays: 7
      });

      expect(session.sessionToken).toBeDefined();
      expect(session.user?.email).toBe('klient@firma.pl');
      expect(mockedRedis.set).toHaveBeenCalledTimes(1);
    });

    it('powinien natychmiast zwrócić sesję z cache Redis jeśli jest aktywna', async () => {
      const cachedSession = {
        id: '33333333-3333-3333-3333-333333333333',
        userId: '11111111-1111-1111-1111-111111111111',
        sessionToken: 'valid_redis_token',
        expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
        createdAt: new Date().toISOString(),
        user: {
          id: '11111111-1111-1111-1111-111111111111',
          email: 'klient@firma.pl',
          name: 'Jan Kowalski',
          role: 'CLIENT',
          provider: 'google',
          providerId: null,
          nip: null,
          companyName: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastLoginAt: new Date().toISOString()
        }
      };

      mockedRedis.get.mockResolvedValueOnce(JSON.stringify(cachedSession));

      const session = await authService.validateSession('valid_redis_token');

      expect(session).not.toBeNull();
      expect(session?.sessionToken).toBe('valid_redis_token');
      expect(session?.user?.email).toBe('klient@firma.pl');
      expect(mockedQuery).not.toHaveBeenCalled();
    });

    it('powinien odpytać bazę PostgreSQL jeśli brak wpisu w Redis (cache miss)', async () => {
      mockedRedis.get.mockResolvedValueOnce(null);

      const mockJoinRow = {
        id: '33333333-3333-3333-3333-333333333333',
        user_id: '11111111-1111-1111-1111-111111111111',
        session_token: 'missed_token',
        expires_at: new Date(Date.now() + 3600 * 1000),
        user_agent: null,
        ip_address: null,
        created_at: new Date(),
        u_id: '11111111-1111-1111-1111-111111111111',
        u_email: 'klient@firma.pl',
        u_name: 'Jan Kowalski',
        u_role: 'CLIENT',
        u_provider: 'google',
        u_provider_id: null,
        u_nip: null,
        u_company_name: null,
        u_created_at: new Date(),
        u_updated_at: new Date(),
        u_last_login_at: new Date()
      };

      mockedQuery.mockResolvedValueOnce({
        rows: [mockJoinRow],
        rowCount: 1,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      mockedRedis.set.mockResolvedValueOnce('OK');

      const session = await authService.validateSession('missed_token');

      expect(session).not.toBeNull();
      expect(session?.user?.email).toBe('klient@firma.pl');
      expect(mockedQuery).toHaveBeenCalledTimes(1);
      expect(mockedRedis.set).toHaveBeenCalledTimes(1);
    });

    it('powinien zwrócić null dla nieważnego tokenu', async () => {
      mockedRedis.get.mockResolvedValueOnce(null);
      mockedQuery.mockResolvedValueOnce({
        rows: [],
        rowCount: 0,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      const session = await authService.validateSession('non_existent_token');
      expect(session).toBeNull();
    });
  });

  describe('terminateSession (Wylogowanie)', () => {
    it('powinien usunąć token z Redis i bazy PostgreSQL', async () => {
      mockedRedis.del.mockResolvedValueOnce(1);
      mockedQuery.mockResolvedValueOnce({
        rows: [],
        rowCount: 1,
        command: 'DELETE',
        oid: 0,
        fields: []
      });

      const result = await authService.terminateSession('token_do_usuniecia');

      expect(result).toBe(true);
      expect(mockedRedis.del).toHaveBeenCalledWith('session:token_do_usuniecia');
      expect(mockedQuery).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM user_sessions'), ['token_do_usuniecia']);
    });
  });

  describe('updateUserRole (RBAC)', () => {
    it('powinien zaktualizować rolę i unieważnić aktywne sesje w Redis', async () => {
      const mockUpdatedUser = {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'klient@firma.pl',
        name: 'Jan Kowalski',
        role: 'ACCOUNTANT',
        provider: 'google',
        provider_id: null,
        nip: null,
        company_name: null,
        created_at: new Date(),
        updated_at: new Date(),
        last_login_at: new Date()
      };

      mockedQuery.mockResolvedValueOnce({
        rows: [mockUpdatedUser],
        rowCount: 1,
        command: 'UPDATE',
        oid: 0,
        fields: []
      });

      mockedQuery.mockResolvedValueOnce({
        rows: [{ session_token: 'token_1' }, { session_token: 'token_2' }],
        rowCount: 2,
        command: 'SELECT',
        oid: 0,
        fields: []
      });

      mockedRedis.del.mockResolvedValue(1);

      const updated = await authService.updateUserRole('11111111-1111-1111-1111-111111111111', 'ACCOUNTANT');

      expect(updated.role).toBe('ACCOUNTANT');
      expect(mockedRedis.del).toHaveBeenCalledWith('session:token_1');
      expect(mockedRedis.del).toHaveBeenCalledWith('session:token_2');
    });
  });
});
