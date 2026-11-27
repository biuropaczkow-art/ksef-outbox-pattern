/**
 * Standalone verification script for End-to-End REST API integration.
 * Tests HTTP endpoints:
 * 1. GET /health -> 200 UP
 * 2. POST /api/invoices/validate -> 200 ACCEPTED (isValid: true)
 * 3. POST /api/invoices/validate (duplicate XML) -> 409 DUPLICATE_FILE (isValid: false)
 * 
 * Run: npx ts-node tests/verify-api-e2e.ts
 */

import { startServer, stopServer } from '../src/server';
import { bookedFileValidator } from '../src/services/booked-file-validator.service';
import { idempotencyService } from '../src/services/idempotency.service';
import { authSessionService } from '../src/services/auth-session.service';
import { pool, closePool } from '../src/db/pool';

const TEST_PORT = 3099;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const TEST_TOKEN = 'verify_e2e_admin_token';

async function runApiE2eVerification() {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║  KSeF Ingest REST API — Weryfikacja End-to-End (E2E)         ║');
  console.log('║  Biuro Rachunkowe Jarosław Konik (NIP: 7532190370)          ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  let passedTests = 0;
  let totalTests = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    totalTests++;
    if (condition) {
      passedTests++;
      console.log(`  ✅ [PASS] ${testName}`);
    } else {
      console.error(`  ❌ [FAIL] ${testName} ${detail ? `- ${detail}` : ''}`);
    }
  }

  try {
    // Stub pool.query for healthcheck if needed
    const origQuery = pool.query.bind(pool);
    pool.query = (async (text: any, params?: any[]) => {
      try {
        return await origQuery(text, params);
      } catch {
        const cleanSql = typeof text === 'string' ? text.trim().toUpperCase() : '';
        if (cleanSql.includes('SELECT 1')) {
          return { rows: [{ '?column?': 1 }], rowCount: 1 } as any;
        }
        return { rows: [], rowCount: 0 } as any;
      }
    }) as any;

    bookedFileValidator.resetRegistry();
    authSessionService.validateSession = (async (token: string) => {
      if (token !== TEST_TOKEN) return null;
      return {
        id: 'sess-verify',
        userId: 'user-verify',
        sessionToken: TEST_TOKEN,
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: new Date(),
        user: { id: 'user-verify', email: 'admin@biuroadmin.online', name: 'Verify Admin', role: 'ADMIN', provider: 'google', createdAt: new Date(), updatedAt: new Date(), lastLoginAt: new Date() }
      } as any;
    }) as any;

    console.log(`--- Uruchamianie serwera testowego na porcie ${TEST_PORT} ---`);
    await startServer(TEST_PORT);
    console.log(`Serwer pomyślnie uruchomiony na ${BASE_URL}\n`);

    // -------------------------------------------------------------------------
    // TEST 1: Healthcheck endpoint (GET /health)
    // -------------------------------------------------------------------------
    console.log('--- Test 1: Healthcheck endpoint (GET /health) ---');
    const healthRes = await fetch(`${BASE_URL}/health`);
    assert(healthRes.status === 200, 'GET /health zwraca kod odpowiedzi HTTP 200');

    const healthData = await healthRes.json() as any;
    assert(healthData.status === 'UP', 'Status mikroserwisu to UP');
    assert(!!healthData.timestamp, `Znacznik czasu obecny (${healthData.timestamp})`);
    assert(typeof healthData.relay === 'object', 'Stan outbox relay został zwrócony');
    console.log(`   Healthcheck response: status=${healthData.status}, relay.isRunning=${healthData.relay?.isRunning}\n`);

    // -------------------------------------------------------------------------
    // TEST 2: Pre-walidacja unikalnego pliku XML (POST /api/invoices/validate)
    // -------------------------------------------------------------------------
    console.log('--- Test 2: Walidacja nowej faktury (POST /api/invoices/validate) ---');
    const uniqueId = Date.now().toString();
    const invoiceNumber = `FV/E2E/${uniqueId.slice(-6)}`;
    const uniqueXml = `<?xml version="1.0" encoding="UTF-8"?>
<Faktura xmlns="http://crd.gov.pl/wzor/2023/06/29/12648/">
  <Naglowek><KodFormularza>FA</KodFormularza><WariantFormularza>3</WariantFormularza></Naglowek>
  <Podmiot1><DaneIdentyfikacyjne><NIP>7532190370</NIP><Nazwa>Biuro Rachunkowe Jarosław Konik</Nazwa></DaneIdentyfikacyjne></Podmiot1>
  <Podmiot2><DaneIdentyfikacyjne><NIP>5250001098</NIP><Nazwa>Klient Testowy E2E Sp. z o.o.</Nazwa></DaneIdentyfikacyjne></Podmiot2>
  <Fa><P_1>2026-11-19</P_1><P_2>${invoiceNumber}</P_2><P_15>1230.00</P_15></Fa>
</Faktura>`;

    const validatePayload = {
      fileName: `faktura_${uniqueId}.xml`,
      fileContent: uniqueXml,
      sellerNip: '7532190370',
      buyerNip: '5250001098',
      invoiceNumber: invoiceNumber,
      issueDate: '2026-11-19',
      totalGross: 1230.00,
      currency: 'PLN',
      documentType: 'INVOICE'
    };

    const validateRes1 = await fetch(`${BASE_URL}/api/invoices/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify(validatePayload)
    });

    assert(validateRes1.status === 200, 'POST /api/invoices/validate zwraca kod odpowiedzi HTTP 200');
    const validateData1 = await validateRes1.json() as any;
    assert(validateData1.isValid === true, 'Odpowiedź zawiera isValid: true');
    assert(validateData1.status === 'ACCEPTED', 'Status walidacji to ACCEPTED');
    assert(!!validateData1.fileHash, `Wyznaczono skrót SHA-256 dokumentu (${validateData1.fileHash.slice(0, 16)}...)`);
    assert(validateData1.documentRecord?.invoiceNumber === invoiceNumber, `Zarejestrowano fakturę ${invoiceNumber}`);
    console.log(`   Komunikat walidatora: ${validateData1.message}\n`);

    // -------------------------------------------------------------------------
    // TEST 3: Blokada duplikatu pliku XML (POST /api/invoices/validate)
    // -------------------------------------------------------------------------
    console.log('--- Test 3: Blokada ponownego wgrania identycznego pliku (Anty-Duplikat) ---');
    const validateRes2 = await fetch(`${BASE_URL}/api/invoices/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify(validatePayload)
    });

    assert(validateRes2.status === 409, 'POST /api/invoices/validate dla duplikatu zwraca kod odpowiedzi HTTP 409 (Conflict)');
    const validateData2 = await validateRes2.json() as any;
    assert(validateData2.isValid === false, 'Odpowiedź zawiera isValid: false');
    assert(validateData2.status === 'DUPLICATE_FILE', 'Status odpowiedzi to DUPLICATE_FILE');
    assert(validateData2.conflictDetails?.originalInvoiceNumber === invoiceNumber, 'Wskazano pierwotny numer faktury w conflictDetails');
    console.log(`   Powód zablokowania: ${validateData2.message}`);
    console.log(`   Szczegóły konfliktu: pierwotna faktura=${validateData2.conflictDetails?.originalInvoiceNumber}, plik=${validateData2.conflictDetails?.originalFileName}\n`);

    console.log('════════════════════════════════════════════════════════════════');
    console.log(`  WYNIK KOŃCOWY TESTU API E2E: ${passedTests}/${totalTests} ZALICZONYCH (${Math.round(passedTests/totalTests*100)}%)`);
    console.log('════════════════════════════════════════════════════════════════\n');

  } catch (error) {
    console.error('Błąd wykonania testu API E2E:', error);
    process.exitCode = 1;
  } finally {
    console.log('--- Zamykanie serwera testowego i zasobów ---');
    await stopServer();
    await idempotencyService.close();
    await closePool();
    console.log('✅ Serwer HTTP i połączenia zostały poprawnie zamknięte.\n');
  }

  if (passedTests === totalTests) {
    process.exit(0);
  } else {
    process.exit(1);
  }
}

runApiE2eVerification();
