import crypto from 'crypto';
import { query } from '../db/pool';
import { redis } from './idempotency.service';
import { User, UserSession, UpsertUserInput, CreateSessionOptions, UserRole } from '../types/auth';

const DEFAULT_ADMIN_EMAILS = [
  'admin@biuroadmin.online',
  'biuro@biuroadmin.online',
  'jaroslaw.konik@biuroadmin.online'
];

export class AuthSessionService {
  private adminEmails: Set<string>;

  constructor(customAdminEmails?: string[]) {
    const envEmails = process.env.ADMIN_EMAILS ? process.env.ADMIN_EMAILS.split(',').map(e => e.trim().toLowerCase()) : [];
    const list = [...DEFAULT_ADMIN_EMAILS, ...envEmails, ...(customAdminEmails || [])];
    this.adminEmails = new Set(list.map(e => e.toLowerCase()));
  }

  /**
   * Zapisuje lub aktualizuje użytkownika w bazie PostgreSQL (Google OAuth / ChatGPT Actions)
   */
  async upsertUser(input: UpsertUserInput): Promise<User> {
    const email = input.email.trim().toLowerCase();
    const provider = input.provider || 'google';
    const isDefaultAdmin = this.adminEmails.has(email);
    const assignedRole: UserRole = isDefaultAdmin ? 'ADMIN' : 'CLIENT';

    const sql = `
      INSERT INTO users (
        email, name, role, provider, provider_id, nip, company_name, last_login_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      ON CONFLICT (email) DO UPDATE SET
        name = COALESCE(EXCLUDED.name, users.name),
        provider = EXCLUDED.provider,
        provider_id = COALESCE(EXCLUDED.provider_id, users.provider_id),
        nip = COALESCE(EXCLUDED.nip, users.nip),
        company_name = COALESCE(EXCLUDED.company_name, users.company_name),
        role = CASE WHEN users.role IN ('ADMIN', 'ACCOUNTANT') THEN users.role ELSE $3 END,
        last_login_at = NOW(),
        updated_at = NOW()
      RETURNING *;
    `;

    const res = await query(sql, [
      email,
      input.name || null,
      assignedRole,
      provider,
      input.providerId || null,
      input.nip || null,
      input.companyName || null
    ]);

    return this.mapUserRow(res.rows[0]);
  }

  /**
   * Tworzy sesję użytkownika z kryptograficznie bezpiecznym tokenem i zapisem w Redis
   */
  async createSession(userId: string, opts?: CreateSessionOptions): Promise<UserSession> {
    const sessionToken = crypto.randomBytes(32).toString('hex');
    const ttlDays = opts?.ttlDays || 7;
    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);

    const sql = `
      INSERT INTO user_sessions (
        user_id, session_token, expires_at, user_agent, ip_address
      ) VALUES ($1, $2, $3, $4, $5)
      RETURNING *;
    `;

    const res = await query(sql, [
      userId,
      sessionToken,
      expiresAt,
      opts?.userAgent || null,
      opts?.ipAddress || null
    ]);

    const user = await this.getUserById(userId);
    const session = this.mapSessionRow(res.rows[0], user || undefined);

    // Cache w Redis dla natychmiastowej weryfikacji w locie (<1ms)
    await this.cacheSessionInRedis(session, ttlDays * 86400);

    return session;
  }

  /**
   * Pobiera i weryfikuje sesję użytkownika (z Redis cache lub PostgreSQL fallback)
   */
  async validateSession(sessionToken: string): Promise<UserSession | null> {
    if (!sessionToken || typeof sessionToken !== 'string') {
      return null;
    }

    const redisKey = `session:${sessionToken}`;

    // 1. Sprawdź Redis cache
    try {
      const cached = await redis.get(redisKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        const expiresAt = new Date(parsed.expiresAt);
        if (expiresAt > new Date()) {
          return {
            ...parsed,
            expiresAt,
            createdAt: new Date(parsed.createdAt),
            user: parsed.user ? {
              ...parsed.user,
              createdAt: new Date(parsed.user.createdAt),
              updatedAt: new Date(parsed.user.updatedAt),
              lastLoginAt: new Date(parsed.user.lastLoginAt)
            } : undefined
          };
        }
      }
    } catch (err) {
      // Ignoruj błąd Redis, fallback do bazy
    }

    // 2. Fallback do PostgreSQL
    const sql = `
      SELECT s.*, 
             u.id as u_id, u.email as u_email, u.name as u_name, u.role as u_role,
             u.provider as u_provider, u.provider_id as u_provider_id,
             u.nip as u_nip, u.company_name as u_company_name,
             u.created_at as u_created_at, u.updated_at as u_updated_at,
             u.last_login_at as u_last_login_at
      FROM user_sessions s
      JOIN users u ON s.user_id = u.id
      WHERE s.session_token = $1 AND s.expires_at > NOW();
    `;

    const res = await query(sql, [sessionToken]);
    if (res.rows.length === 0) {
      return null;
    }

    const row = res.rows[0];
    const user: User = {
      id: row.u_id,
      email: row.u_email,
      name: row.u_name,
      role: row.u_role as UserRole,
      provider: row.u_provider,
      providerId: row.u_provider_id,
      nip: row.u_nip,
      companyName: row.u_company_name,
      createdAt: new Date(row.u_created_at),
      updatedAt: new Date(row.u_updated_at),
      lastLoginAt: new Date(row.u_last_login_at)
    };

    const session = this.mapSessionRow(row, user);

    // Odśwież cache w Redis dla pozostałego czasu ważności
    const remainingSeconds = Math.max(0, Math.floor((session.expiresAt.getTime() - Date.now()) / 1000));
    if (remainingSeconds > 0) {
      await this.cacheSessionInRedis(session, remainingSeconds);
    }

    return session;
  }

  /**
   * Kończy sesję (wylogowanie)
   */
  async terminateSession(sessionToken: string): Promise<boolean> {
    if (!sessionToken) return false;

    // Usuń z Redis
    try {
      await redis.del(`session:${sessionToken}`);
    } catch {}

    // Usuń z PostgreSQL
    const res = await query(`DELETE FROM user_sessions WHERE session_token = $1`, [sessionToken]);
    return (res.rowCount || 0) > 0;
  }

  /**
   * Pobiera użytkownika po ID
   */
  async getUserById(id: string): Promise<User | null> {
    const res = await query(`SELECT * FROM users WHERE id = $1`, [id]);
    if (res.rows.length === 0) return null;
    return this.mapUserRow(res.rows[0]);
  }

  /**
   * Pobiera użytkownika po Emailu
   */
  async getUserByEmail(email: string): Promise<User | null> {
    const res = await query(`SELECT * FROM users WHERE email = $1`, [email.trim().toLowerCase()]);
    if (res.rows.length === 0) return null;
    return this.mapUserRow(res.rows[0]);
  }

  /**
   * Zmienia rolę użytkownika (RBAC)
   */
  async updateUserRole(userId: string, role: UserRole): Promise<User> {
    const res = await query(
      `UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [role, userId]
    );
    if (res.rows.length === 0) {
      throw new Error(`Użytkownik o ID ${userId} nie istnieje`);
    }

    // Unieważnij tokeny sesyjne i cache kluczy API w Redis, aby natychmiast odświeżyć uprawnienia
    const sessions = await query(`SELECT session_token FROM user_sessions WHERE user_id = $1`, [userId]);
    for (const row of sessions?.rows || []) {
      try {
        await redis.del(`session:${row.session_token}`);
      } catch {}
    }

    try {
      const apiKeys = await query(`SELECT key_hash FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
      for (const row of apiKeys?.rows || []) {
        if (row.key_hash) {
          await redis.del(`apikey:${row.key_hash}`);
        }
      }
    } catch {}

    return this.mapUserRow(res.rows[0]);
  }

  /**
   * Lista użytkowników (dla panelu administratora)
   */
  async listUsers(limit = 50, offset = 0): Promise<User[]> {
    const res = await query(
      `SELECT * FROM users ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    return res.rows.map(r => this.mapUserRow(r));
  }

  private async cacheSessionInRedis(session: UserSession, ttlSeconds: number): Promise<void> {
    try {
      await redis.set(`session:${session.sessionToken}`, JSON.stringify(session), 'EX', ttlSeconds);
    } catch (err) {
      // Ignoruj błąd zapisu do Redis
    }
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

  private mapSessionRow(row: any, user?: User): UserSession {
    return {
      id: row.id,
      userId: row.user_id,
      sessionToken: row.session_token,
      expiresAt: new Date(row.expires_at),
      userAgent: row.user_agent || null,
      ipAddress: row.ip_address || null,
      createdAt: new Date(row.created_at),
      user
    };
  }
}

export const authSessionService = new AuthSessionService();
