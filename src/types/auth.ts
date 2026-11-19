export type UserRole = 'ADMIN' | 'ACCOUNTANT' | 'CLIENT';
export type AuthProvider = 'google' | 'chatgpt';

export interface User {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  provider: AuthProvider;
  providerId: string | null;
  nip: string | null;
  companyName: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAt: Date;
}

export interface UserSession {
  id: string;
  userId: string;
  sessionToken: string;
  expiresAt: Date;
  userAgent?: string | null;
  ipAddress?: string | null;
  createdAt: Date;
  user?: User;
}

export interface UpsertUserInput {
  email: string;
  name?: string | null;
  role?: UserRole;
  provider?: AuthProvider;
  providerId?: string | null;
  nip?: string | null;
  companyName?: string | null;
}

export interface CreateSessionOptions {
  userAgent?: string | null;
  ipAddress?: string | null;
  ttlDays?: number;
}
