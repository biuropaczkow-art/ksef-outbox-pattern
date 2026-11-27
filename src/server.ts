import http from 'http';
import crypto from 'crypto';
import { invoiceService } from './services/invoice.service';
import { bookedFileValidator } from './services/booked-file-validator.service';
import { 
  edoreczeniaService, 
  DuplicateAwizoError, 
  AwizoNotFoundError, 
  InvalidUpdStateError 
} from './services/edoreczenia.service';
import { outboxRelay } from './relay/outbox-relay';
import { authSessionService } from './services/auth-session.service';
import { apiKeyService } from './services/api-key.service';
import { pool } from './db/pool';
import dotenv from 'dotenv';

dotenv.config();

const PORT = parseInt(process.env.API_PORT || '3001', 10);

const DEFAULT_ALLOWED_ORIGINS = [
  'https://portal.biuroadmin.online',
  'https://biuroadmin.online'
];

function getAllowedOrigins(): string[] {
  const fromEnv = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return Array.from(new Set([...DEFAULT_ALLOWED_ORIGINS, ...fromEnv]));
}

function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return false;
  if (getAllowedOrigins().includes(origin)) return true;
  if (process.env.NODE_ENV !== 'production') {
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  }
  return false;
}

function buildSecurityHeaders(req: http.IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-session-token, x-api-key, x-sentinel-token'
  };

  if (origin && isOriginAllowed(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Vary'] = 'Origin';
  }

  return headers;
}

function safeEqualSecret(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
      if (body.length > 5 * 1024 * 1024) { // 5MB limit
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error('Invalid JSON format'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  statusCode: number,
  data: any,
  extraHeaders: Record<string, string | string[]> = {}
) {
  const existingHeaders = res.getHeaders ? res.getHeaders() : {};
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    ...buildSecurityHeaders(req),
    ...existingHeaders,
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function extractApiKey(req: http.IncomingMessage): string | null {
  const customHeader = req.headers['x-api-key'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim();
  }
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7).trim();
    if (token.startsWith('ba_')) {
      return token;
    }
  }
  return null;
}

function extractSessionToken(req: http.IncomingMessage): string | null {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7).trim();
    if (!token.startsWith('ba_')) {
      return token;
    }
  }
  const customHeader = req.headers['x-session-token'];
  if (typeof customHeader === 'string' && customHeader) {
    return customHeader.trim();
  }
  const cookieHeader = req.headers['cookie'];
  if (cookieHeader) {
    const cookies = cookieHeader.split(';').map(c => c.trim());
    for (const c of cookies) {
      if (c.startsWith('biuroadmin_session=')) {
        return c.substring('biuroadmin_session='.length).trim();
      }
    }
  }
  return null;
}

async function verifyGoogleOAuthToken(params: { accessToken?: string; idToken?: string }): Promise<{
  email: string;
  name?: string;
  sub: string;
} | null> {
  const expectedClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();

  if (params.accessToken) {
    const infoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(params.accessToken)}`);
    if (!infoRes.ok) return null;
    const info = await infoRes.json() as any;

    const aud = info.aud || info.azp;
    if (expectedClientId && aud && aud !== expectedClientId) {
      return null;
    }

    const emailVerified = info.email_verified === true || info.email_verified === 'true';
    let email = typeof info.email === 'string' ? info.email : '';
    let sub = typeof info.sub === 'string' ? info.sub : '';
    let name = typeof info.name === 'string' ? info.name : undefined;

    try {
      const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${params.accessToken}` }
      });
      if (userRes.ok) {
        const profile = await userRes.json() as any;
        if (profile.email && (profile.email_verified === true || profile.email_verified === 'true')) {
          email = profile.email;
        }
        if (profile.sub) sub = profile.sub;
        if (profile.name) name = profile.name;
      }
    } catch {
      // Fallback do zweryfikowanych danych z tokeninfo
    }

    if (!email || !emailVerified) return null;
    return { email, name, sub: sub || email };
  }

  if (params.idToken) {
    const infoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(params.idToken)}`);
    if (!infoRes.ok) return null;
    const info = await infoRes.json() as any;
    const aud = info.aud || info.azp;
    if (expectedClientId && aud && aud !== expectedClientId) {
      return null;
    }
    const emailVerified = info.email_verified === true || info.email_verified === 'true';
    if (!info.email || !emailVerified) return null;
    return {
      email: info.email,
      name: typeof info.name === 'string' ? info.name : undefined,
      sub: typeof info.sub === 'string' ? info.sub : info.email
    };
  }

  return null;
}

async function authenticateRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: {
    requiredScope?: string;
    allowedRoles?: string[];
    allowSentinel?: boolean;
  } = {}
): Promise<boolean> {
  // 1. Wewnętrzny token serwisowy dla watchdoga Sentinel (wyłącznie read-only status)
  if (opts.allowSentinel) {
    const sentinelSecret = (process.env.INTERNAL_SENTINEL_TOKEN || '').trim();
    const headerToken = req.headers['x-sentinel-token'];
    if (sentinelSecret && typeof headerToken === 'string' && safeEqualSecret(headerToken.trim(), sentinelSecret)) {
      (req as any).authMethod = 'sentinel';
      (req as any).user = { id: 'sentinel-internal', email: 'sentinel@biuroadmin.internal', role: 'SERVICE' };
      return true;
    }
  }

  // 2. Klucz API (ChatGPT Actions / Hermes / integracje M2M)
  const rawApiKey = extractApiKey(req);
  if (rawApiKey) {
    const validUser = await apiKeyService.validateApiKey(rawApiKey);
    if (!validUser) {
      sendJson(req, res, 401, {
        success: false,
        error: 'Nieprawidłowy, odwołany lub wygasły klucz API'
      });
      return false;
    }

    const userWithScope = await apiKeyService.validateApiKey(rawApiKey, opts.requiredScope);
    if (!userWithScope) {
      sendJson(req, res, 403, {
        success: false,
        error: `Brak wymaganego uprawnienia dla klucza API (wymagany scope: '${opts.requiredScope}')`,
        keyScopes: validUser.scopes
      });
      return false;
    }

    if (opts.allowedRoles && !opts.allowedRoles.includes(userWithScope.role) && !userWithScope.scopes.includes('all')) {
      sendJson(req, res, 403, {
        success: false,
        error: `Brak uprawnień roli do wykonania operacji (wymagana rola: ${opts.allowedRoles.join(' lub ')})`
      });
      return false;
    }

    (req as any).user = userWithScope;
    (req as any).authMethod = 'api-key';
    return true;
  }

  // 3. Sesja użytkownika (Bearer / x-session-token / HttpOnly cookie)
  const sessionToken = extractSessionToken(req);
  if (!sessionToken) {
    sendJson(req, res, 401, {
      success: false,
      error: 'Wymagane uwierzytelnienie (aktywna sesja użytkownika lub klucz API)'
    });
    return false;
  }

  const session = await authSessionService.validateSession(sessionToken);
  if (!session || !session.user) {
    sendJson(req, res, 401, {
      success: false,
      error: 'Nieprawidłowa lub wygasła sesja użytkownika'
    });
    return false;
  }

  if (opts.allowedRoles && !opts.allowedRoles.includes(session.user.role)) {
    sendJson(req, res, 403, {
      success: false,
      error: `Odmowa dostępu (wymagana rola: ${opts.allowedRoles.join(' lub ')})`
    });
    return false;
  }

  (req as any).user = session.user;
  (req as any).session = session;
  (req as any).authMethod = 'session';
  return true;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, buildSecurityHeaders(req));
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  // Healthcheck endpoint (wyłącznie dla Docker healthchecka / monitoringu UP-DOWN)
  if (req.method === 'GET' && url.pathname === '/health') {
    try {
      await pool.query('SELECT 1');
      sendJson(req, res, 200, {
        status: 'UP',
        timestamp: new Date().toISOString(),
        relay: outboxRelay.getStats()
      });
    } catch (err: any) {
      sendJson(req, res, 503, {
        status: 'DOWN',
        error: err.message
      });
    }
    return;
  }

  // Outbox stats endpoint (wymaga ksef:status lub tokenu Sentinel)
  if (req.method === 'GET' && url.pathname === '/api/outbox/stats') {
    if (!(await authenticateRequest(req, res, { requiredScope: 'ksef:status', allowSentinel: true }))) return;
    try {
      const stats = await outboxRelay.getOutboxStats();
      sendJson(req, res, 200, {
        success: true,
        stats,
        relayState: outboxRelay.getStats()
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // Lista faktur w Outboxie (zgodność z OpenAPI 3.1.0 GET /api/invoices)
  if (req.method === 'GET' && url.pathname === '/api/invoices') {
    if (!(await authenticateRequest(req, res, { requiredScope: 'invoices:read' }))) return;
    try {
      const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 100);
      const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
      const ksefStatus = (url.searchParams.get('ksefStatus') || url.searchParams.get('status') || undefined) as any;
      const sellerNip = url.searchParams.get('sellerNip') || undefined;
      const buyerNip = url.searchParams.get('buyerNip') || undefined;
      const fromDate = url.searchParams.get('fromDate') || undefined;
      const toDate = url.searchParams.get('toDate') || undefined;

      const result = await invoiceService.listInvoices({
        sellerNip,
        buyerNip,
        ksefStatus,
        fromDate,
        toDate,
        limit,
        offset
      });

      sendJson(req, res, 200, {
        success: true,
        total: result.total,
        count: result.invoices.length,
        invoices: result.invoices
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // Pre-validation endpoint (anti-double booking check)
  if (req.method === 'POST' && url.pathname === '/api/invoices/validate') {
    if (!(await authenticateRequest(req, res, { requiredScope: 'invoices:write' }))) return;
    try {
      const body = await parseJsonBody(req);
      const validation = await bookedFileValidator.validateAndBookDocument({
        fileName: body.fileName || 'document.xml',
        fileContent: body.fileContent || '',
        sellerNip: body.sellerNip || '',
        buyerNip: body.buyerNip || '',
        invoiceNumber: body.invoiceNumber || '',
        issueDate: body.issueDate || new Date().toISOString().split('T')[0],
        totalGross: Number(body.totalGross || 0),
        currency: body.currency || 'PLN',
        documentType: body.documentType || 'INVOICE',
        originalKsefNumber: body.originalKsefNumber,
        originalInvoiceNumber: body.originalInvoiceNumber,
        correctionReason: body.correctionReason
      });
      sendJson(req, res, validation.isValid ? 200 : 409, validation);
    } catch (err: any) {
      sendJson(req, res, 400, { success: false, error: err.message });
    }
    return;
  }

  // Ingest invoice into Transactional Outbox
  if (req.method === 'POST' && url.pathname === '/api/invoices') {
    if (!(await authenticateRequest(req, res, { requiredScope: 'invoices:write' }))) return;
    try {
      const body = await parseJsonBody(req);
      
      // 1. Walidacja antyduplikatowa
      if (body.fileContent) {
        const val = await bookedFileValidator.validateAndBookDocument({
          fileName: body.fileName || `${body.invoiceNumber}.xml`,
          fileContent: body.fileContent,
          sellerNip: body.sellerNip || '',
          buyerNip: body.buyerNip || '',
          invoiceNumber: body.invoiceNumber || '',
          issueDate: body.issueDate || new Date().toISOString().split('T')[0],
          totalGross: Number(body.totalGross || 0),
          currency: body.currency || 'PLN',
          documentType: body.invoiceType === 'KOR' ? 'CORRECTION' : 'INVOICE',
          originalKsefNumber: body.originalKsefNumber,
          originalInvoiceNumber: body.originalInvoiceNumber,
          correctionReason: body.correctionReason
        });
        if (!val.isValid) {
          sendJson(req, res, 409, {
            success: false,
            error: `Zablokowano duplikat: ${val.status}`,
            message: val.message,
            conflictDetails: val.conflictDetails
          });
          return;
        }
      }

      // 2. Atomowy zapis faktury i outbox eventu
      const invoice = await invoiceService.createInvoice(body);
      
      sendJson(req, res, 201, {
        success: true,
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        ksefStatus: invoice.ksefStatus,
        totalGross: invoice.totalGross,
        currency: invoice.currency,
        createdAt: invoice.createdAt
      });
    } catch (err: any) {
      console.error('Invoice creation error:', err);
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // =========================================================================
  // e-Doręczenia (ADE) Endpoints
  // =========================================================================

  // GET /api/edoreczenia/deadlines — alerty o zbliżających się terminach
  if (req.method === 'GET' && url.pathname === '/api/edoreczenia/deadlines') {
    if (!(await authenticateRequest(req, res, { requiredScope: 'edoreczenia:read', allowSentinel: true }))) return;
    try {
      const atParam = url.searchParams.get('at');
      const evalDate = atParam ? new Date(atParam) : new Date();
      const deadlines = await edoreczeniaService.getDeadlinesAsync(evalDate);
      const stats = await edoreczeniaService.getStatsAsync();
      sendJson(req, res, 200, {
        success: true,
        timestamp: evalDate.toISOString(),
        count: deadlines.length,
        deadlines,
        stats
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // GET /api/edoreczenia oraz GET /api/edoreczenia/messages — lista zarejestrowanych pism ADE z wyliczonymi terminami
  if (req.method === 'GET' && (url.pathname === '/api/edoreczenia' || url.pathname === '/api/edoreczenia/messages')) {
    if (!(await authenticateRequest(req, res, { requiredScope: 'edoreczenia:read' }))) return;
    try {
      const status = url.searchParams.get('status') as any;
      const recipient = url.searchParams.get('recipient') || undefined;
      const sender = url.searchParams.get('sender') || undefined;
      const caseReference = url.searchParams.get('caseReference') || url.searchParams.get('case_reference') || undefined;

      const messages = await edoreczeniaService.getAllMessagesAsync({
        status,
        recipient,
        sender,
        caseReference
      });
      const stats = await edoreczeniaService.getStatsAsync();

      sendJson(req, res, 200, {
        success: true,
        count: messages.length,
        messages,
        stats
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // POST /api/edoreczenia/incoming oraz POST /api/edoreczenia/messages/receive — rejestracja nowego awizo
  if (req.method === 'POST' && (url.pathname === '/api/edoreczenia/incoming' || url.pathname === '/api/edoreczenia/messages/receive')) {
    if (!(await authenticateRequest(req, res, { requiredScope: 'edoreczenia:write', allowedRoles: ['ADMIN', 'ACCOUNTANT', 'SERVICE'] }))) return;
    try {
      const body = await parseJsonBody(req);
      const isLegacyEndpoint = url.pathname === '/api/edoreczenia/incoming';
      const defaultStatus = isLegacyEndpoint ? 'AWIZO_OCZEKUJE' : 'RECEIVED';
      const message = await edoreczeniaService.registerAwizoAsync(body, { defaultStatus });
      sendJson(req, res, 201, {
        success: true,
        message
      });
    } catch (err: any) {
      if (err instanceof DuplicateAwizoError) {
        sendJson(req, res, 409, {
          success: false,
          error: err.message,
          code: 'DUPLICATE_MESSAGE_ID'
        });
      } else if (err.message && err.message.includes('jest wymagane')) {
        sendJson(req, res, 400, {
          success: false,
          error: err.message
        });
      } else {
        sendJson(req, res, 500, { success: false, error: err.message });
      }
    }
    return;
  }

  // POST /api/edoreczenia/messages/:id/confirm-upd oraz POST /api/edoreczenia/:id/upd — manualne odebranie i wygenerowanie UPD
  const confirmUpdMatch = url.pathname.match(/^\/api\/edoreczenia\/messages\/([^/]+)\/confirm-upd$/);
  const legacyUpdMatch = url.pathname.match(/^\/api\/edoreczenia\/([^/]+)\/upd$/);
  const matchedUpd = confirmUpdMatch || legacyUpdMatch;

  if (req.method === 'POST' && matchedUpd) {
    if (!(await authenticateRequest(req, res, { requiredScope: 'edoreczenia:write', allowedRoles: ['ADMIN', 'ACCOUNTANT'] }))) return;
    try {
      const idOrMessageId = decodeURIComponent(matchedUpd[1]);
      const body = await parseJsonBody(req);
      const signer = body.signedBy || body.confirmedBy;

      if (!signer || !signer.trim()) {
        sendJson(req, res, 400, {
          success: false,
          error: 'Wymagane jest wskazanie osoby manualnie podpisującej UPD (signedBy / confirmedBy).'
        });
        return;
      }

      // confirm-upd ustala status CONFIRMED zgodnie z żelazną zasadą Safety-First W-08
      const targetStatus = confirmUpdMatch ? 'CONFIRMED' : 'ODEBRANE_UPD';

      const message = await edoreczeniaService.signManualUpdAsync(
        idOrMessageId,
        signer,
        body.signedAt || body.confirmedAt,
        body.metadata || body.signatureMetadata,
        targetStatus
      );

      sendJson(req, res, 200, {
        success: true,
        message
      });
    } catch (err: any) {
      if (err instanceof AwizoNotFoundError) {
        sendJson(req, res, 404, { success: false, error: err.message });
      } else if (err instanceof InvalidUpdStateError) {
        sendJson(req, res, 409, { success: false, error: err.message });
      } else {
        sendJson(req, res, 500, { success: false, error: err.message });
      }
    }
    return;
  }

  // GET /api/edoreczenia/messages/:id oraz GET /api/edoreczenia/:id — szczegóły konkretnego pisma ADE
  const getMsgMatch = url.pathname.match(/^\/api\/edoreczenia\/messages\/([^/]+)$/);
  const getSingleMatch = url.pathname.match(/^\/api\/edoreczenia\/([^/]+)$/);
  const singleMatchTarget = getMsgMatch || (
    getSingleMatch && 
    getSingleMatch[1] !== 'incoming' && 
    getSingleMatch[1] !== 'deadlines' && 
    getSingleMatch[1] !== 'messages' 
      ? getSingleMatch 
      : null
  );

  if (req.method === 'GET' && singleMatchTarget) {
    if (!(await authenticateRequest(req, res, { requiredScope: 'edoreczenia:read' }))) return;
    try {
      const idOrMessageId = decodeURIComponent(singleMatchTarget[1]);
      const message = await edoreczeniaService.getMessageByIdAsync(idOrMessageId);
      if (!message) {
        sendJson(req, res, 404, { success: false, error: `Nie znaleziono pisma: ${idOrMessageId}` });
        return;
      }
      sendJson(req, res, 200, { success: true, message });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // =========================================================================
  // Auth & Session (RBAC) Endpoints (Zadanie W-04)
  // =========================================================================

  // POST /api/auth/login — logowanie wyłącznie po weryfikacji tokena OAuth lub zaufanego mostka
  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    try {
      const body = await parseJsonBody(req);
      const provider = String(body.provider || 'GOOGLE').toUpperCase();

      let verifiedEmail: string | null = null;
      let verifiedName: string | undefined = undefined;
      let verifiedProviderId: string | undefined = undefined;

      if (provider === 'GOOGLE') {
        if (!body.accessToken && !body.idToken) {
          sendJson(req, res, 401, {
            success: false,
            error: 'Wymagany jest ważny token Google OAuth (accessToken lub idToken).'
          });
          return;
        }
        const googleUser = await verifyGoogleOAuthToken({
          accessToken: typeof body.accessToken === 'string' ? body.accessToken : undefined,
          idToken: typeof body.idToken === 'string' ? body.idToken : undefined
        });
        if (!googleUser) {
          sendJson(req, res, 401, {
            success: false,
            error: 'Nieprawidłowy, wygasły lub niezweryfikowany token Google OAuth.'
          });
          return;
        }
        verifiedEmail = googleUser.email;
        verifiedName = googleUser.name;
        verifiedProviderId = googleUser.sub;
      } else {
        const bridgeSecret = (process.env.INTERNAL_AUTH_BRIDGE_SECRET || '').trim();
        const headerSecret = req.headers['x-internal-auth-secret'];
        if (!bridgeSecret || typeof headerSecret !== 'string' || !safeEqualSecret(headerSecret.trim(), bridgeSecret)) {
          sendJson(req, res, 401, {
            success: false,
            error: 'Logowanie tym dostawcą wymaga zweryfikowanego mostka serwerowego.'
          });
          return;
        }
        if (!body.email || typeof body.email !== 'string') {
          sendJson(req, res, 400, { success: false, error: 'Email jest wymagany' });
          return;
        }
        verifiedEmail = body.email;
        verifiedName = typeof body.name === 'string' ? body.name : undefined;
        verifiedProviderId = typeof body.providerId === 'string' ? body.providerId : undefined;
      }

      if (!verifiedEmail) {
        sendJson(req, res, 401, { success: false, error: 'Brak zweryfikowanego adresu e-mail.' });
        return;
      }

      const user = await authSessionService.upsertUser({
        email: verifiedEmail,
        name: verifiedName,
        provider: provider as any,
        providerId: verifiedProviderId,
        nip: typeof body.nip === 'string' ? body.nip : undefined,
        companyName: typeof body.companyName === 'string' ? body.companyName : undefined
      });

      const userAgent = (req.headers['user-agent'] as string) || undefined;
      const ipAddress = ((req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '').split(',')[0].trim();

      const session = await authSessionService.createSession(user.id, {
        userAgent,
        ipAddress,
        ttlDays: 7
      });

      const isSecureCookie = req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';

      sendJson(req, res, 200, {
        success: true,
        user,
        session: {
          token: session.sessionToken,
          expiresAt: session.expiresAt
        }
      }, {
        'Set-Cookie': `biuroadmin_session=${session.sessionToken}; Path=/; HttpOnly; SameSite=Lax${isSecureCookie ? '; Secure' : ''}; Max-Age=${7 * 86400}`
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // GET /api/auth/me — weryfikacja aktualnej sesji
  if (req.method === 'GET' && url.pathname === '/api/auth/me') {
    try {
      const token = extractSessionToken(req);
      if (!token) {
        sendJson(req, res, 200, { success: true, authenticated: false, user: null });
        return;
      }

      const session = await authSessionService.validateSession(token);
      if (!session || !session.user) {
        sendJson(req, res, 200, { success: true, authenticated: false, user: null });
        return;
      }

      sendJson(req, res, 200, {
        success: true,
        authenticated: true,
        user: session.user,
        sessionToken: session.sessionToken
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // POST /api/auth/logout — wylogowanie i unieważnienie sesji
  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    try {
      const token = extractSessionToken(req);
      if (token) {
        await authSessionService.terminateSession(token);
      }

      const isSecureCookie = req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';

      sendJson(req, res, 200, {
        success: true,
        loggedOut: true
      }, {
        'Set-Cookie': `biuroadmin_session=; Path=/; HttpOnly; SameSite=Lax${isSecureCookie ? '; Secure' : ''}; Max-Age=0`
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // GET /api/auth/users — lista użytkowników (tylko ADMIN)
  if (req.method === 'GET' && url.pathname === '/api/auth/users') {
    try {
      const token = extractSessionToken(req);
      if (!token) {
        sendJson(req, res, 401, { success: false, error: 'Wymagane uwierzytelnienie' });
        return;
      }

      const session = await authSessionService.validateSession(token);
      if (!session || !session.user || session.user.role !== 'ADMIN') {
        sendJson(req, res, 403, { success: false, error: 'Odmowa dostępu (wymagana rola ADMIN)' });
        return;
      }

      const users = await authSessionService.listUsers();
      sendJson(req, res, 200, {
        success: true,
        count: users.length,
        users
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // =========================================================================
  // API Keys Management Endpoints (Zadanie W-05 ChatGPT Actions)
  // =========================================================================

  // POST /api/auth/api-keys — tworzenie nowego klucza API (wymaga aktywnej sesji)
  if (req.method === 'POST' && url.pathname === '/api/auth/api-keys') {
    try {
      const token = extractSessionToken(req);
      if (!token) {
        sendJson(req, res, 401, { success: false, error: 'Wymagane uwierzytelnienie sesją użytkownika' });
        return;
      }

      const session = await authSessionService.validateSession(token);
      if (!session || !session.user) {
        sendJson(req, res, 401, { success: false, error: 'Nieprawidłowa lub wygasła sesja' });
        return;
      }

      const body = await parseJsonBody(req);
      if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
        sendJson(req, res, 400, { success: false, error: 'Nazwa klucza API jest wymagana' });
        return;
      }

      const createdKey = await apiKeyService.generateApiKey(
        session.user.id,
        body.name.trim(),
        body.scopes || ['invoices:read'],
        body.expiresInDays
      );

      sendJson(req, res, 201, {
        success: true,
        apiKey: createdKey
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // GET /api/auth/api-keys — lista kluczy API bieżącego użytkownika (wymaga aktywnej sesji)
  if (req.method === 'GET' && url.pathname === '/api/auth/api-keys') {
    try {
      const token = extractSessionToken(req);
      if (!token) {
        sendJson(req, res, 401, { success: false, error: 'Wymagane uwierzytelnienie sesją użytkownika' });
        return;
      }

      const session = await authSessionService.validateSession(token);
      if (!session || !session.user) {
        sendJson(req, res, 401, { success: false, error: 'Nieprawidłowa lub wygasła sesja' });
        return;
      }

      const keys = await apiKeyService.listApiKeys(session.user.id);
      sendJson(req, res, 200, {
        success: true,
        count: keys.length,
        apiKeys: keys
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // DELETE /api/auth/api-keys/:id — odwołanie klucza API (wymaga aktywnej sesji)
  const deleteApiKeyMatch = url.pathname.match(/^\/api\/auth\/api-keys\/([^/]+)$/);
  if (req.method === 'DELETE' && deleteApiKeyMatch) {
    try {
      const token = extractSessionToken(req);
      if (!token) {
        sendJson(req, res, 401, { success: false, error: 'Wymagane uwierzytelnienie sesją użytkownika' });
        return;
      }

      const session = await authSessionService.validateSession(token);
      if (!session || !session.user) {
        sendJson(req, res, 401, { success: false, error: 'Nieprawidłowa lub wygasła sesja' });
        return;
      }

      const apiKeyId = decodeURIComponent(deleteApiKeyMatch[1]);
      const revoked = await apiKeyService.revokeApiKey(session.user.id, apiKeyId);
      if (!revoked) {
        sendJson(req, res, 404, { success: false, error: 'Klucz API nie został znaleziony lub został już unieważniony' });
        return;
      }

      sendJson(req, res, 200, {
        success: true,
        revoked: true,
        id: apiKeyId
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // POST /api/auth/api-keys/revoke — unieważnienie klucza API przez POST (wymaga aktywnej sesji)
  if (req.method === 'POST' && url.pathname === '/api/auth/api-keys/revoke') {
    try {
      const token = extractSessionToken(req);
      if (!token) {
        sendJson(req, res, 401, { success: false, error: 'Wymagane uwierzytelnienie sesją użytkownika' });
        return;
      }

      const session = await authSessionService.validateSession(token);
      if (!session || !session.user) {
        sendJson(req, res, 401, { success: false, error: 'Nieprawidłowa lub wygasła sesja' });
        return;
      }

      const body = await parseJsonBody(req);
      const apiKeyId = body.id || body.apiKeyId;
      if (!apiKeyId) {
        sendJson(req, res, 400, { success: false, error: 'Wymagane jest podanie parametru id lub apiKeyId' });
        return;
      }

      const revoked = await apiKeyService.revokeApiKey(session.user.id, apiKeyId);
      if (!revoked) {
        sendJson(req, res, 404, { success: false, error: 'Klucz API nie został znaleziony lub został już unieważniony' });
        return;
      }

      sendJson(req, res, 200, {
        success: true,
        revoked: true,
        id: apiKeyId
      });
    } catch (err: any) {
      sendJson(req, res, 500, { success: false, error: err.message });
    }
    return;
  }

  // Not Found
  sendJson(req, res, 404, { error: 'Not Found' });
});

export function startServer(port?: number): Promise<http.Server> {
  const listenPort = port || PORT;
  return new Promise(resolve => {
    server.listen(listenPort, () => {
      console.log(`🌐 KSeF Ingest REST API listening on port ${listenPort}`);
      resolve(server);
    });
  });
}

export function stopServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof (server as any).closeAllConnections === 'function') {
      (server as any).closeAllConnections();
    }
    server.close(err => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export { server };

if (require.main === module) {
  startServer();
}
