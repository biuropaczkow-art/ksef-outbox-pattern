import { User } from './auth';

export type ApiKeyScope = 
  | 'invoices:read' 
  | 'invoices:write' 
  | 'ksef:status' 
  | 'edoreczenia:read' 
  | 'all';

export interface ApiKey {
  id: string;
  userId: string;
  keyPrefix: string;
  keyHash: string;
  name: string;
  scopes: string[];
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
}

export interface CreateApiKeyRequest {
  name: string;
  scopes: (ApiKeyScope | string)[];
  expiresInDays?: number;
}

export interface CreateApiKeyResponse {
  apiKey: string;
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  expiresAt: Date | null;
  createdAt: Date;
}

export interface ApiKeySummary {
  id: string;
  userId?: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  status: 'active' | 'revoked' | 'expired';
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
}

export interface ValidatedApiKeyUser extends User {
  apiKeyId: string;
  keyPrefix: string;
  scopes: string[];
}
