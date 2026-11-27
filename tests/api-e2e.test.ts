import { startServer, stopServer } from '../src/server';
import { bookedFileValidator } from '../src/services/booked-file-validator.service';
import { idempotencyService } from '../src/services/idempotency.service';
import { authSessionService } from '../src/services/auth-session.service';

jest.mock('../src/db/pool', () => {
  return {
    pool: {
      query: jest.fn(async (text: string, params?: any[]) => {
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }),
      end: jest.fn(async () => {})
    },
    query: jest.fn(async () => ({ rows: [{ count: '0', '?column?': 1 }], rowCount: 1 })),
    transaction: jest.fn(async (cb: any) => cb({ query: jest.fn() })),
    closePool: jest.fn(async () => {})
  };
});

const TEST_PORT = 3099;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const TEST_TOKEN = 'e2e_test_session_token';

describe('KSeF Outbox Pattern — End-to-End REST API Integration Tests', () => {
  beforeAll(async () => {
    bookedFileValidator.resetRegistry();
    jest.spyOn(authSessionService, 'validateSession').mockImplementation(async (token: string) => {
      if (token !== TEST_TOKEN) return null;
      return {
        id: 'sess-e2e',
        userId: 'user-e2e',
        sessionToken: TEST_TOKEN,
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: new Date(),
        user: {
          id: 'user-e2e',
          email: 'admin@biuroadmin.online',
          name: 'Admin E2E',
          role: 'ADMIN',
          provider: 'google',
          createdAt: new Date(),
          updatedAt: new Date(),
          lastLoginAt: new Date()
        }
      } as any;
    });
    await startServer(TEST_PORT);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await stopServer();
    await idempotencyService.close();
  });

  test('Krok 0: Endpointy biznesowe i /api/auth/login bez tokena odrzucają żądanie (401)', async () => {
    const res1 = await fetch(`${BASE_URL}/api/edoreczenia/messages`, { headers: { Connection: 'close' } });
    expect(res1.status).toBe(401);

    const res2 = await fetch(`${BASE_URL}/api/invoices`, { headers: { Connection: 'close' } });
    expect(res2.status).toBe(401);

    const res3 = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ email: 'fake@evil.pl', role: 'ADMIN' })
    });
    expect(res3.status).toBe(401);
  });

  test('Krok 1: GET /health zwraca HTTP 200 oraz status UP', async () => {
    const res = await fetch(`${BASE_URL}/health`, {
      headers: { 'Connection': 'close' }
    });
    expect(res.status).toBe(200);

    const data = await res.json() as any;
    expect(data.status).toBe('UP');
    expect(data.timestamp).toBeDefined();
    expect(data.relay).toBeDefined();
  });

  test('Krok 1b: GET /api/invoices z aktywną sesją zwraca listę faktur (HTTP 200)', async () => {
    const res = await fetch(`${BASE_URL}/api/invoices`, {
      headers: { 'Authorization': `Bearer ${TEST_TOKEN}`, 'Connection': 'close' }
    });
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.success).toBe(true);
    expect(Array.isArray(data.invoices)).toBe(true);
  });

  test('Krok 2: POST /api/invoices/validate z unikalnym XML zwraca HTTP 200 i isValid: true', async () => {
    const uniqueId = Date.now();
    const payload = {
      fileName: `faktura_${uniqueId}.xml`,
      fileContent: `<Faktura><Numer>FV/E2E/${uniqueId}</Numer><Kwota>1230.00</Kwota></Faktura>`,
      sellerNip: '7532190370',
      buyerNip: '5250001098',
      invoiceNumber: `FV/E2E/${uniqueId}`,
      issueDate: '2026-11-19',
      totalGross: 1230.00,
      currency: 'PLN',
      documentType: 'INVOICE'
    };

    const res = await fetch(`${BASE_URL}/api/invoices/validate`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${TEST_TOKEN}`,
        'Connection': 'close'
      },
      body: JSON.stringify(payload)
    });

    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.isValid).toBe(true);
    expect(data.status).toBe('ACCEPTED');
    expect(data.fileHash).toBeDefined();
    expect(data.documentRecord).toBeDefined();
    expect(data.documentRecord.invoiceNumber).toBe(`FV/E2E/${uniqueId}`);
  });

  test('Krok 3: POST /api/invoices/validate z tym samym plikiem zwraca HTTP 409 i DUPLICATE_FILE', async () => {
    const uniqueId = `dup_${Date.now()}`;
    const payload = {
      fileName: `faktura_${uniqueId}.xml`,
      fileContent: `<Faktura><Numer>FV/E2E/${uniqueId}</Numer><Kwota>999.00</Kwota></Faktura>`,
      sellerNip: '7532190370',
      buyerNip: '5250001098',
      invoiceNumber: `FV/E2E/${uniqueId}`,
      issueDate: '2026-11-19',
      totalGross: 999.00,
      currency: 'PLN',
      documentType: 'INVOICE'
    };

    // First request - should be ACCEPTED
    const res1 = await fetch(`${BASE_URL}/api/invoices/validate`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${TEST_TOKEN}`,
        'Connection': 'close'
      },
      body: JSON.stringify(payload)
    });
    expect(res1.status).toBe(200);
    const data1 = await res1.json() as any;
    expect(data1.isValid).toBe(true);

    // Second request with exact same XML content - must be rejected as duplicate
    const res2 = await fetch(`${BASE_URL}/api/invoices/validate`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${TEST_TOKEN}`,
        'Connection': 'close'
      },
      body: JSON.stringify(payload)
    });
    expect(res2.status).toBe(409);
    const data2 = await res2.json() as any;
    expect(data2.isValid).toBe(false);
    expect(data2.status).toBe('DUPLICATE_FILE');
    expect(data2.conflictDetails).toBeDefined();
    expect(data2.conflictDetails.originalInvoiceNumber).toBe(`FV/E2E/${uniqueId}`);
  });
});
