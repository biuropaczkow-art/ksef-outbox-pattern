import { startServer, stopServer } from '../src/server';
import { bookedFileValidator } from '../src/services/booked-file-validator.service';
import { idempotencyService } from '../src/services/idempotency.service';

jest.mock('../src/db/pool', () => {
  return {
    pool: {
      query: jest.fn(async (text: string, params?: any[]) => {
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }),
      end: jest.fn(async () => {})
    },
    query: jest.fn(async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 })),
    transaction: jest.fn(async (cb: any) => cb({ query: jest.fn() })),
    closePool: jest.fn(async () => {})
  };
});

const TEST_PORT = 3099;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

describe('KSeF Outbox Pattern — End-to-End REST API Integration Tests', () => {
  beforeAll(async () => {
    bookedFileValidator.resetRegistry();
    await startServer(TEST_PORT);
  });

  afterAll(async () => {
    await stopServer();
    await idempotencyService.close();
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
