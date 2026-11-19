import crypto from 'crypto';
import { query } from '../db/pool';
import { redis } from './idempotency.service';
import { User, UserRole } from '../types/auth';
import { 
  ApiKey, 
  ApiKeyScope, 
  CreateApiKeyRequest, 
  CreateApiKeyResponse, 
  ApiKeySummary, 
  ValidatedApiKeyUser 
} from '../types/api-key';

export class ApiKeyService {
  /**
   * Sprawdza czy lista uprawnień klucza pokrywa wymagany zakres.
   * Zakres 'all' pokrywa dowolny zakres.
   * Zakres 'invoices:write' pokrywa również 'invoices:read'.
   */
  hasScope(scopes: string[], requiredScope?: string): boolean {
    if (!requiredScope) return true;
    if (scopes.includes('all')) return true;
    if (scopes.includes(requiredScope)) return true;
    if (requiredScope === 'invoices:read' && scopes.includes('invoices:write')) return true;
    return false;
  }

  /**
   * Generuje nowy klucz API o formacie ba_live_<32 bajty hex>,
   * liczy hash SHA-256, zapisuje w PostgreSQL oraz w cache Redis.
   */
  async generateApiKey(
    userId: string,
    name: string,
    scopes: (ApiKeyScope | string)[],
    expiresInDays?: number
  ): Promise<CreateApiKeyResponse> {
    if (!name || !name.trim()) {
      throw new Error('Nazwa klucza API jest wymagana');
    }

    // Pobierz użytkownika
    const userRes = await query('SELECT * FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) {
      throw new Error(`Użytkownik o ID ${userId} nie istnieje`);
    }
    const user = this.mapUserRow(userRes.rows[0]);

    // Format: ba_live_<32 bajty hex = 64 znaki hex>
    const randomHex = crypto.randomBytes(32).toString('hex');
    const rawKey = `ba_live_${randomHex}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const keyPrefix = `${rawKey.substring(0, 16)}...`;

    const cleanScopes = Array.from(
      new Set(scopes && scopes.length > 0 ? scopes : ['invoices:read'])
    );

    const expiresAt = expiresInDays && expiresInDays > 0
      ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000)
      : null;

    const sql = `
      INSERT INTO api_keys (
        user_id, key_prefix, key_hash, name, scopes, created_at, expires_at
      ) VALUES ($1, $2, $3, $4, $5, NOW(), $6)
      RETURNING *;
    `;

    const res = await query(sql, [
      userId,
      keyPrefix,
      keyHash,
      name.trim(),
      cleanScopes,
      expiresAt
    ]);

    const row = res.rows[0];
    const savedScopes = Array.isArray(row.scopes)
      ? row.scopes
      : (typeof row.scopes === 'string' ? JSON.parse(row.scopes) : cleanScopes);

    const response: CreateApiKeyResponse = {
      apiKey: rawKey,
      id: row.id,
      name: row.name,
      keyPrefix: keyPrefix,
      scopes: savedScopes,
      expiresAt: row.expires_at ? new Date(row.expires_at) : null,
      createdAt: new Date(row.created_at)
    };

    // Zapisz w Redis cache
    const cacheData = {
      id: row.id,
      userId: user.id,
      name: row.name,
      keyPrefix: row.key_prefix,
      scopes: savedScopes,
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      user
    };

    const ttlSeconds = expiresAt
      ? Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000))
      : 30 * 24 * 60 * 60; // 30 dni domyślnego cache dla kluczy bezterminowych

    try {
      await redis.set(`apikey:${keyHash}`, JSON.stringify(cacheData), 'EX', ttlSeconds);
    } catch (err) {
      // Ignoruj błędy zapisu do Redis (fallback do DB)
    }

    return response;
  }

  /**
   * Weryfikuje klucz API:
   * 1. Liczy SHA-256 z podanego klucza
   * 2. Sprawdza w Redis, a w razie cache miss w PostgreSQL
   * 3. Sprawdza czy klucz nie jest odwołany i czy nie wygasł
   * 4. Sprawdza wymagany zakres uprawnień (requiredScope)
   * 5. Asynchronicznie aktualizuje last_used_at
   * 6. Zwraca powiązanego usera z metadanymi klucza
   */
  async validateApiKey(
    rawKey: string,
    requiredScope?: string
  ): Promise<ValidatedApiKeyUser | null> {
    if (!rawKey || typeof rawKey !== 'string' || !rawKey.trim().startsWith('ba_')) {
      return null;
    }

    const trimmedKey = rawKey.trim();
    const keyHash = crypto.createHash('sha256').update(trimmedKey).digest('hex');
    const redisKey = `apikey:${keyHash}`;

    // 1. Sprawdź Redis cache
    try {
      const cached = await redis.get(redisKey);
      if (cached) {
        const data = JSON.parse(cached);

        // Sprawdź czy klucz wygasł
        if (data.expiresAt && new Date(data.expiresAt) < new Date()) {
          return null;
        }

        // Sprawdź uprawnienia
        const scopes: string[] = Array.isArray(data.scopes) ? data.scopes : [];
        if (requiredScope && !this.hasScope(scopes, requiredScope)) {
          return null;
        }

        // Asynchroniczna aktualizacja last_used_at bez blokowania odpowiedzi
        this.updateLastUsedAt(data.id).catch(() => {});

        return {
          ...data.user,
          createdAt: new Date(data.user.createdAt),
          updatedAt: new Date(data.user.updatedAt),
          lastLoginAt: new Date(data.user.lastLoginAt),
          apiKeyId: data.id,
          keyPrefix: data.keyPrefix,
          scopes
        };
      }
    } catch (err) {
      // Błąd Redis, przejdź do PostgreSQL
    }

    // 2. Fallback do bazy PostgreSQL
    const sql = `
      SELECT k.*, 
             u.id as u_id, u.email as u_email, u.name as u_name, u.role as u_role,
             u.provider as u_provider, u.provider_id as u_provider_id,
             u.nip as u_nip, u.company_name as u_company_name,
             u.created_at as u_created_at, u.updated_at as u_updated_at,
             u.last_login_at as u_last_login_at
      FROM api_keys k
      JOIN users u ON k.user_id = u.id
      WHERE k.key_hash = $1 
        AND k.revoked_at IS NULL 
        AND (k.expires_at IS NULL OR k.expires_at > NOW());
    `;

    const res = await query(sql, [keyHash]);
    if (res.rows.length === 0) {
      return null;
    }

    const row = res.rows[0];
    const scopes: string[] = Array.isArray(row.scopes)
      ? row.scopes
      : (typeof row.scopes === 'string' ? JSON.parse(row.scopes) : []);

    // Sprawdź uprawnienia
    if (requiredScope && !this.hasScope(scopes, requiredScope)) {
      return null;
    }

    const user: User = {
      id: row.u_id,
      email: row.u_email,
      name: row.u_name || null,
      role: row.u_role as UserRole,
      provider: row.u_provider,
      providerId: row.u_provider_id || null,
      nip: row.u_nip || null,
      companyName: row.u_company_name || null,
      createdAt: new Date(row.u_created_at),
      updatedAt: new Date(row.u_updated_at),
      lastLoginAt: new Date(row.u_last_login_at)
    };

    const validatedUser: ValidatedApiKeyUser = {
      ...user,
      apiKeyId: row.id,
      keyPrefix: row.key_prefix,
      scopes
    };

    // Asynchroniczna aktualizacja last_used_at
    this.updateLastUsedAt(row.id).catch(() => {});

    // Odśwież cache w Redis
    const expiresAt = row.expires_at ? new Date(row.expires_at) : null;
    const ttlSeconds = expiresAt
      ? Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000))
      : 30 * 24 * 60 * 60;

    try {
      const cachePayload = {
        id: row.id,
        userId: user.id,
        name: row.name,
        keyPrefix: row.key_prefix,
        scopes,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        user
      };
      await redis.set(redisKey, JSON.stringify(cachePayload), 'EX', ttlSeconds);
    } catch (err) {
      // Ignoruj błąd Redis
    }

    return validatedUser;
  }

  /**
   * Zwraca listę kluczy API danego użytkownika bez ujawniania hasha klucza.
   */
  async listApiKeys(userId: string): Promise<ApiKeySummary[]> {
    const sql = `
      SELECT id, user_id, key_prefix, name, scopes, created_at, expires_at, revoked_at, last_used_at
      FROM api_keys
      WHERE user_id = $1
      ORDER BY created_at DESC;
    `;

    const res = await query(sql, [userId]);
    return res.rows.map(row => {
      let status: 'active' | 'revoked' | 'expired' = 'active';
      if (row.revoked_at) {
        status = 'revoked';
      } else if (row.expires_at && new Date(row.expires_at) < new Date()) {
        status = 'expired';
      }

      const scopes = Array.isArray(row.scopes)
        ? row.scopes
        : (typeof row.scopes === 'string' ? JSON.parse(row.scopes) : []);

      return {
        id: row.id,
        userId: row.user_id,
        name: row.name,
        keyPrefix: row.key_prefix,
        scopes,
        status,
        createdAt: new Date(row.created_at),
        expiresAt: row.expires_at ? new Date(row.expires_at) : null,
        revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
        lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : null
      };
    });
  }

  /**
   * Odwołuje klucz API: ustawia revoked_at = NOW() i usuwa klucz z cache Redis.
   */
  async revokeApiKey(userId: string, apiKeyId: string): Promise<boolean> {
    const sql = `
      UPDATE api_keys
      SET revoked_at = NOW()
      WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
      RETURNING key_hash;
    `;

    const res = await query(sql, [apiKeyId, userId]);
    if (res.rows.length === 0) {
      return false;
    }

    const keyHash = res.rows[0].key_hash;
    try {
      await redis.del(`apikey:${keyHash}`);
    } catch (err) {
      // Ignoruj błędy Redis
    }

    return true;
  }

  /**
   * Asynchroniczna aktualizacja znacznika czasu ostatniego użycia
   */
  async updateLastUsedAt(apiKeyId: string): Promise<void> {
    await query(`UPDATE api_keys SET last_used_at = NOW() WHERE id = $1`, [apiKeyId]);
  }

  private mapUserRow(row: any): User {
    return {
      id: row.id,
      email: row.email,
      name: row.name || null,
      role: row.role as UserRole,
      provider: row.provider,
      providerId: row.provider_id || null,
      nip: row.nip || null,
      companyName: row.company_name || null,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
      lastLoginAt: new Date(row.last_login_at)
    };
  }
}

export const apiKeyService = new ApiKeyService();
