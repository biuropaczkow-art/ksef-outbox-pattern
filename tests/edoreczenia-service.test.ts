import { 
  edoreczeniaService, 
  DuplicateAwizoError, 
  AwizoNotFoundError, 
  InvalidUpdStateError,
  EdoreczeniaService 
} from '../src/services/edoreczenia.service';
import { startServer, stopServer } from '../src/server';
import { idempotencyService } from '../src/services/idempotency.service';
import { authSessionService } from '../src/services/auth-session.service';

jest.mock('../src/db/pool', () => {
  return {
    pool: {
      query: jest.fn(async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 })),
      end: jest.fn(async () => {})
    },
    query: jest.fn(async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 })),
    transaction: jest.fn(async (cb: any) => cb({ query: jest.fn() })),
    closePool: jest.fn(async () => {})
  };
});

const TEST_PORT = 3097;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

describe('e-Doręczenia (ADE) Microservice Engine & REST API Tests', () => {
  beforeEach(() => {
    edoreczeniaService.resetRegistry();
  });

  describe('1. Rejestracja nowego awizo i kalkulacja terminów', () => {
    test('Powinno poprawnie zarejestrować awizo ze statusem AWIZO_OCZEKUJE i 14-dniowym terminem fikcji', () => {
      const receivedAt = '2026-11-01T10:00:00.000Z';
      const message = edoreczeniaService.registerAwizo({
        messageId: 'ADE-MSG-001',
        sender: 'AE:PL-12345-67890-ABCDE (Urząd Skarbowy w Nysie)',
        recipient: 'AE:PL-98765-43210-ZYXWV (Biuro Rachunkowe Jarosław Konik)',
        subject: 'Zawiadomienie o zamiarze wszczęcia kontroli podatkowej',
        caseReference: 'US-Nysa.402.12.2026',
        receivedAt,
        proceduralDaysLimit: 14,
        content: 'Treść zawiadomienia w formacie ADE',
        attachments: [
          { name: 'zawiadomienie.pdf', size: 102400, hash: 'sha256-mock-hash' }
        ]
      });

      expect(message.id).toBeDefined();
      expect(message.messageId).toBe('ADE-MSG-001');
      expect(message.status).toBe('AWIZO_OCZEKUJE');
      expect(message.updReceived).toBe(false);
      expect(message.updSignedAt).toBeUndefined();
      expect(message.signedBy).toBeUndefined();
      expect(message.proceduralDaysLimit).toBe(14);

      // Weryfikacja daty fikcji doręczenia: dokładnie 14 dni od receivedAt (art. 42 ustawy o doręczeniach elektronicznych)
      const expectedFiction = new Date(new Date(receivedAt).getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
      expect(message.fictionDeadlineAt).toBe(expectedFiction);

      // Prognozowany termin procesowy w przypadku fikcji doręczenia
      const expectedProcedural = new Date(new Date(expectedFiction).getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
      expect(message.estimatedProceduralDeadlineAt).toBe(expectedProcedural);
    });

    test('Powinno uwzględnić niestandardowy termin procesowy (np. 7 dni na zażalenie/sprzeciw)', () => {
      const receivedAt = '2026-11-05T08:30:00.000Z';
      const message = edoreczeniaService.registerAwizo({
        messageId: 'ADE-POSTANOWIENIE-002',
        sender: 'Urząd Celno-Skarbowy w Opolu',
        recipient: '7532190370',
        subject: 'Postanowienie o nałożeniu kary porządkowej (termin na zażalenie: 7 dni)',
        caseReference: 'UCS.430.77.2026',
        receivedAt,
        proceduralDaysLimit: 7
      });

      expect(message.proceduralDaysLimit).toBe(7);
      const expectedFiction = new Date(new Date(receivedAt).getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
      const expectedProcedural = new Date(new Date(expectedFiction).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
      expect(message.fictionDeadlineAt).toBe(expectedFiction);
      expect(message.estimatedProceduralDeadlineAt).toBe(expectedProcedural);
    });

    test('Powinno odrzucić rejestrację awizo z brakującymi polami wymaganymi', () => {
      expect(() => {
        edoreczeniaService.registerAwizo({
          messageId: '',
          sender: 'US',
          recipient: 'Podatnik',
          subject: 'Temat',
          caseReference: '123'
        });
      }).toThrow('Pole messageId jest wymagane');

      expect(() => {
        edoreczeniaService.registerAwizo({
          messageId: 'MSG-TEST',
          sender: '',
          recipient: 'Podatnik',
          subject: 'Temat',
          caseReference: '123'
        });
      }).toThrow('Pole sender jest wymagane');
    });
  });

  describe('2. Weryfikacja idempotencji (unikalność messageId)', () => {
    test('Ponowna próba rejestracji tego samego messageId musi zgłosić DuplicateAwizoError', () => {
      edoreczeniaService.registerAwizo({
        messageId: 'ADE-IDEM-999',
        sender: 'ZUS',
        recipient: 'Platnik',
        subject: 'Informacja o stanie konta',
        caseReference: 'ZUS/2026/01'
      });

      expect(() => {
        edoreczeniaService.registerAwizo({
          messageId: 'ADE-IDEM-999',
          sender: 'ZUS',
          recipient: 'Platnik',
          subject: 'Informacja o stanie konta - powtórka',
          caseReference: 'ZUS/2026/01'
        });
      }).toThrow(DuplicateAwizoError);
    });

    test('Weryfikacja idempotencji powinna ignorować zbędne spacje wokół messageId', () => {
      edoreczeniaService.registerAwizo({
        messageId: 'ADE-TRIM-123',
        sender: 'US',
        recipient: 'Platnik',
        subject: 'Wezwanie',
        caseReference: 'REF-1'
      });

      expect(() => {
        edoreczeniaService.registerAwizo({
          messageId: '   ADE-TRIM-123   ',
          sender: 'US',
          recipient: 'Platnik',
          subject: 'Wezwanie 2',
          caseReference: 'REF-1'
        });
      }).toThrow(DuplicateAwizoError);
    });
  });

  describe('3. Żelazna reguła: zakaz automatycznego wystawiania UPD i obsługa manualna', () => {
    test('Rejestracja awizo nigdy nie może automatycznie wygenerować UPD (updReceived=false)', () => {
      const message = edoreczeniaService.registerAwizo({
        messageId: 'ADE-AUTO-CHECK-001',
        sender: 'US',
        recipient: 'Klient',
        subject: 'Decyzja wymiarowa',
        caseReference: 'DEC-2026'
      });

      expect(message.updReceived).toBe(false);
      expect(message.updSignedAt).toBeUndefined();
      expect(message.effectiveDeliveryAt).toBeUndefined();
      expect(message.proceduralDeadlineAt).toBeUndefined();
    });

    test('Manualne podpisanie UPD przez uprawnionego pracownika zmienia status na ODEBRANE_UPD i ustala bieg terminu procesowego', () => {
      const receivedAt = '2026-11-01T12:00:00.000Z';
      const msg = edoreczeniaService.registerAwizo({
        messageId: 'ADE-MANUAL-UPD-001',
        sender: 'Pierwszy US w Opolu',
        recipient: 'Klient Biura',
        subject: 'Wezwanie do złożenia wyjaśnień (termin 7 dni)',
        caseReference: 'WEZW-111/2026',
        receivedAt,
        proceduralDaysLimit: 7
      });

      // Manualne podpisanie UPD w 5. dniu od wpłynięcia awizo
      const signDate = '2026-11-06T15:30:00.000Z';
      const signedMessage = edoreczeniaService.signManualUpd(
        msg.id,
        'Jarosław Konik (Doradca Podatkowy)',
        signDate,
        { signMethod: 'KwalifikowanyPodpisElektroniczny_XAdES' }
      );

      expect(signedMessage.status).toBe('ODEBRANE_UPD');
      expect(signedMessage.updReceived).toBe(true);
      expect(signedMessage.signedBy).toBe('Jarosław Konik (Doradca Podatkowy)');
      expect(signedMessage.updSignedAt).toBe(signDate);
      expect(signedMessage.effectiveDeliveryAt).toBe(signDate);

      // Termin procesowy biegnie od momentu manualnego podpisania UPD (+ 7 dni)
      const expectedDeadline = new Date(new Date(signDate).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
      expect(signedMessage.proceduralDeadlineAt).toBe(expectedDeadline);
      expect(signedMessage.metadata?.signMethod).toBe('KwalifikowanyPodpisElektroniczny_XAdES');
    });

    test('Powinno umożliwić podpisanie UPD przekazując messageId zamiast UUID', () => {
      edoreczeniaService.registerAwizo({
        messageId: 'ADE-BY-MSGID-001',
        sender: 'KAS',
        recipient: 'Klient',
        subject: 'Pismo',
        caseReference: 'KAS-1'
      });

      const updated = edoreczeniaService.signManualUpd('ADE-BY-MSGID-001', 'Księgowy Tomasz');
      expect(updated.status).toBe('ODEBRANE_UPD');
      expect(updated.updReceived).toBe(true);
      expect(updated.signedBy).toBe('Księgowy Tomasz');
    });

    test('Powinno zablokować próbę powtórnego podpisania już odebranego UPD', () => {
      const msg = edoreczeniaService.registerAwizo({
        messageId: 'ADE-DOUBLE-UPD',
        sender: 'US',
        recipient: 'Klient',
        subject: 'Wezwanie',
        caseReference: '123'
      });

      edoreczeniaService.signManualUpd(msg.id, 'Jan Kowalski');

      expect(() => {
        edoreczeniaService.signManualUpd(msg.id, 'Anna Nowak');
      }).toThrow(InvalidUpdStateError);
    });

    test('Powinno zgłosić błąd przy próbie podpisania bez wskazania osoby podpisującej', () => {
      const msg = edoreczeniaService.registerAwizo({
        messageId: 'ADE-NO-SIGNER',
        sender: 'US',
        recipient: 'Klient',
        subject: 'Wezwanie',
        caseReference: '123'
      });

      expect(() => {
        edoreczeniaService.signManualUpd(msg.id, '   ');
      }).toThrow('wskazanie osoby podpisującej');
    });

    test('Powinno zgłosić AwizoNotFoundError dla nieistniejącego identyfikatora', () => {
      expect(() => {
        edoreczeniaService.signManualUpd('NON-EXISTENT-ID', 'Jan');
      }).toThrow(AwizoNotFoundError);
    });
  });

  describe('4. Fikcja doręczenia (art. 42 ustawy o doręczeniach elektronicznych)', () => {
    test('Pismo oczekujące na awizo przez mniej niż 14 dni pozostaje w statusie AWIZO_OCZEKUJE', () => {
      const receivedAt = '2026-11-01T00:00:00.000Z';
      edoreczeniaService.registerAwizo({
        messageId: 'ADE-FICTION-NOT-YET',
        sender: 'US',
        recipient: 'Klient',
        subject: 'Pismo w toku',
        caseReference: 'FICT-1',
        receivedAt
      });

      // Sprawdzenie w 13. dniu
      const day13 = new Date('2026-11-14T12:00:00.000Z');
      const transitioned = edoreczeniaService.evaluateFictionDeadlines(day13);

      expect(transitioned.length).toBe(0);
      const msg = edoreczeniaService.getMessageById('ADE-FICTION-NOT-YET')!;
      expect(msg.status).toBe('AWIZO_OCZEKUJE');
      expect(msg.effectiveDeliveryAt).toBeUndefined();
    });

    test('Po upływie 14 dni pismo automatycznie przechodzi w stan FIKCJA_DORECZENIA', () => {
      const receivedAt = '2026-11-01T10:00:00.000Z';
      const msg = edoreczeniaService.registerAwizo({
        messageId: 'ADE-FICTION-EXPIRED',
        sender: 'US Nysa',
        recipient: 'Klient Biura',
        subject: 'Decyzja ostateczna',
        caseReference: 'FICT-2',
        receivedAt,
        proceduralDaysLimit: 14
      });

      // Sprawdzenie w 15. dniu (po 14-dniowym terminie awizo)
      const day15 = new Date('2026-11-16T10:00:00.000Z');
      const transitioned = edoreczeniaService.evaluateFictionDeadlines(day15);

      expect(transitioned.length).toBe(1);
      const updated = edoreczeniaService.getMessageById(msg.id)!;
      expect(updated.status).toBe('FIKCJA_DORECZENIA');
      expect(updated.updReceived).toBe(false); // Brak manualnego UPD!

      // Data doręczenia to data fikcji (upływ 14 dni od wpłynięcia na ADE)
      expect(updated.effectiveDeliveryAt).toBe(msg.fictionDeadlineAt);

      // Termin procesowy biegnie od daty fikcji doręczenia (+14 dni)
      const expectedProcedural = new Date(new Date(msg.fictionDeadlineAt).getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
      expect(updated.proceduralDeadlineAt).toBe(expectedProcedural);
    });

    test('Kategoryczny zakaz wystawienia manualnego UPD po wystąpieniu fikcji doręczenia', () => {
      const receivedAt = '2026-11-01T10:00:00.000Z';
      const msg = edoreczeniaService.registerAwizo({
        messageId: 'ADE-FICTION-BLOCKED-UPD',
        sender: 'US',
        recipient: 'Klient',
        subject: 'Wezwanie',
        caseReference: 'FICT-3',
        receivedAt
      });

      // Ewaluacja w 15. dniu - pismo przechodzi w fikcję
      const day15 = new Date('2026-11-16T10:00:00.000Z');
      edoreczeniaService.evaluateFictionDeadlines(day15);

      // Próba podpisania UPD po dacie fikcji musi zostać zablokowana
      expect(() => {
        edoreczeniaService.signManualUpd(msg.id, 'Jan Kowalski', '2026-11-16T11:00:00.000Z');
      }).toThrow(InvalidUpdStateError);

      expect(() => {
        edoreczeniaService.signManualUpd(msg.id, 'Jan Kowalski', '2026-11-16T11:00:00.000Z');
      }).toThrow('fikcja doręczenia z mocy prawa');
    });

    test('Próba manualnego odebrania z datą późniejszą niż 14 dni blokuje podpisanie i oznacza fikcję', () => {
      const receivedAt = '2026-11-01T10:00:00.000Z';
      const msg = edoreczeniaService.registerAwizo({
        messageId: 'ADE-LATE-SIGN-ATTEMPT',
        sender: 'US',
        recipient: 'Klient',
        subject: 'Wezwanie',
        caseReference: 'FICT-4',
        receivedAt
      });

      // Jeszcze nie wywołano evaluateFictionDeadlines, ale próba podpisania jest z datą po 14 dniach
      expect(() => {
        edoreczeniaService.signManualUpd(msg.id, 'Jan Kowalski', '2026-11-16T00:00:00.000Z');
      }).toThrow('fikcja doręczenia z mocy prawa');

      const checked = edoreczeniaService.getMessageById(msg.id)!;
      expect(checked.status).toBe('FIKCJA_DORECZENIA');
    });
  });

  describe('5. Monitorowanie i alerty o terminach (getDeadlines)', () => {
    test('Powinno generować alerty dla zbliżających się fikcji doręczenia i terminów procesowych', () => {
      const baseNow = new Date('2026-11-10T10:00:00.000Z');

      // 1. Pismo z odległą fikcją (wpłynęło przed chwilą, zostało 14 dni) -> INFO
      edoreczeniaService.registerAwizo({
        messageId: 'ADE-ALERT-INFO',
        sender: 'ZUS',
        recipient: 'Podatnik',
        subject: 'Zaświadczenie',
        caseReference: 'REF-INFO',
        receivedAt: '2026-11-10T09:00:00.000Z'
      });

      // 2. Pismo zbliżające się do fikcji (wpłynęło 12 dni temu, zostało ~2 dni) -> WARNING
      edoreczeniaService.registerAwizo({
        messageId: 'ADE-ALERT-WARN',
        sender: 'US',
        recipient: 'Podatnik',
        subject: 'Kontrola podatkowa',
        caseReference: 'REF-WARN',
        receivedAt: '2026-10-29T10:00:00.000Z'
      });

      // 3. Pismo z <24h do fikcji (wpłynęło 13 dni i 18h temu, zostało 6h) -> CRITICAL
      edoreczeniaService.registerAwizo({
        messageId: 'ADE-ALERT-CRIT',
        sender: 'KAS',
        recipient: 'Podatnik',
        subject: 'Krytyczne wezwanie',
        caseReference: 'REF-CRIT',
        receivedAt: '2026-10-27T16:00:00.000Z'
      });

      // 4. Pismo odebrane manualnie z krótkim terminem procesowym (1 dzień do końca) -> CRITICAL
      const odebraneMsg = edoreczeniaService.registerAwizo({
        messageId: 'ADE-PROC-CRIT',
        sender: 'Sąd Administracyjny',
        recipient: 'Podatnik',
        subject: 'Postanowienie WSA (7 dni na zażalenie)',
        caseReference: 'WSA-777',
        receivedAt: '2026-11-01T10:00:00.000Z',
        proceduralDaysLimit: 7
      });
      // Podpisane 6 dni temu -> został 1 dzień
      edoreczeniaService.signManualUpd(odebraneMsg.id, 'Doradca', '2026-11-04T10:00:00.000Z');

      // 5. Pismo z upłyniętym terminem procesowym -> EXPIRED
      const expiredMsg = edoreczeniaService.registerAwizo({
        messageId: 'ADE-PROC-EXPIRED',
        sender: 'US',
        recipient: 'Podatnik',
        subject: 'Stare wezwanie',
        caseReference: 'OLD-999',
        receivedAt: '2026-10-10T10:00:00.000Z',
        proceduralDaysLimit: 7
      });
      // Podpisane 20 dni temu -> termin minął 13 dni temu
      edoreczeniaService.signManualUpd(expiredMsg.id, 'Doradca', '2026-10-20T10:00:00.000Z');

      const alerts = edoreczeniaService.getDeadlines(baseNow);

      expect(alerts.length).toBeGreaterThanOrEqual(5);

      const expiredAlert = alerts.find(a => a.messageId === 'ADE-PROC-EXPIRED');
      expect(expiredAlert?.severity).toBe('EXPIRED');
      expect(expiredAlert?.alertType).toBe('PROCEDURAL_DEADLINE_EXPIRED');

      const critFictionAlert = alerts.find(a => a.messageId === 'ADE-ALERT-CRIT');
      expect(critFictionAlert?.severity).toBe('CRITICAL');
      expect(critFictionAlert?.alertType).toBe('UPCOMING_FICTION');

      const warnFictionAlert = alerts.find(a => a.messageId === 'ADE-ALERT-WARN');
      expect(warnFictionAlert?.severity).toBe('WARNING');

      const infoFictionAlert = alerts.find(a => a.messageId === 'ADE-ALERT-INFO');
      expect(infoFictionAlert?.severity).toBe('INFO');

      // Weryfikacja porządku sortowania: najpierw EXPIRED i CRITICAL
      expect(alerts[0].severity).toBe('EXPIRED');
      expect(alerts[1].severity).toBe('CRITICAL');
    });
  });

  describe('6. Integracja REST API serwera (src/server.ts)', () => {
    const ADMIN_TOKEN = 'test_ade_admin_session_token';
    const CLIENT_TOKEN = 'test_ade_client_session_token';
    const authHeaders = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${ADMIN_TOKEN}`,
      'Connection': 'close'
    };
    const getHeaders = {
      'Authorization': `Bearer ${ADMIN_TOKEN}`,
      'Connection': 'close'
    };

    beforeAll(async () => {
      jest.spyOn(authSessionService, 'validateSession').mockImplementation(async (token: string) => {
        if (token === ADMIN_TOKEN) {
          return {
            id: 'sess-ade-admin',
            userId: 'user-ade-admin',
            sessionToken: ADMIN_TOKEN,
            expiresAt: new Date(Date.now() + 3600_000),
            createdAt: new Date(),
            user: { id: 'user-ade-admin', email: 'admin@biuroadmin.online', name: 'Jarosław Konik', role: 'ADMIN', provider: 'google', createdAt: new Date(), updatedAt: new Date(), lastLoginAt: new Date() }
          } as any;
        }
        if (token === CLIENT_TOKEN) {
          return {
            id: 'sess-ade-client',
            userId: 'user-ade-client',
            sessionToken: CLIENT_TOKEN,
            expiresAt: new Date(Date.now() + 3600_000),
            createdAt: new Date(),
            user: { id: 'user-ade-client', email: 'klient@firma.pl', name: 'Klient', role: 'CLIENT', provider: 'google', createdAt: new Date(), updatedAt: new Date(), lastLoginAt: new Date() }
          } as any;
        }
        return null;
      });
      await startServer(TEST_PORT);
    });

    afterAll(async () => {
      jest.restoreAllMocks();
      await stopServer();
      await idempotencyService.close();
    });

    test('GET /api/edoreczenia/messages bez sesji zwraca 401, a CLIENT nie może podpisać UPD (403)', async () => {
      const unauthRes = await fetch(`${BASE_URL}/api/edoreczenia/messages`, { headers: { Connection: 'close' } });
      expect(unauthRes.status).toBe(401);

      const clientUpdRes = await fetch(`${BASE_URL}/api/edoreczenia/messages/ANY-ID/confirm-upd`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${CLIENT_TOKEN}`, Connection: 'close' },
        body: JSON.stringify({ signedBy: 'Klient' })
      });
      expect(clientUpdRes.status).toBe(403);
    });

    test('POST /api/edoreczenia/incoming — poprawna rejestracja nowego awizo (HTTP 201)', async () => {
      const payload = {
        messageId: 'REST-API-ADE-001',
        sender: 'Drugi Urząd Skarbowy w Opolu',
        recipient: 'Biuro Rachunkowe Konik',
        subject: 'Zawiadomienie o czynnościach sprawdzających',
        caseReference: 'CS-441/2026',
        proceduralDaysLimit: 14,
        content: 'Treść pisma elektronicznego'
      };

      const res = await fetch(`${BASE_URL}/api/edoreczenia/incoming`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(payload)
      });

      expect(res.status).toBe(201);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.message.messageId).toBe('REST-API-ADE-001');
      expect(data.message.status).toBe('AWIZO_OCZEKUJE');
      expect(data.message.updReceived).toBe(false);
      expect(data.message.fictionDeadlineAt).toBeDefined();
    });

    test('POST /api/edoreczenia/incoming — odrzucenie duplikatu messageId (HTTP 409)', async () => {
      const payload = {
        messageId: 'REST-API-DUPLICATE-MSG',
        sender: 'US Nysa',
        recipient: 'Klient',
        subject: 'Wezwanie pierwotne',
        caseReference: 'DUP-001'
      };

      const res1 = await fetch(`${BASE_URL}/api/edoreczenia/incoming`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(payload)
      });
      expect(res1.status).toBe(201);

      // Próba ponownego wysłania tego samego awizo
      const res2 = await fetch(`${BASE_URL}/api/edoreczenia/incoming`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(payload)
      });
      expect(res2.status).toBe(409);
      const data2 = await res2.json() as any;
      expect(data2.success).toBe(false);
      expect(data2.code).toBe('DUPLICATE_MESSAGE_ID');
      expect(data2.error).toContain('idempotencja');
    });

    test('POST /api/edoreczenia/incoming — walidacja brakujących pól (HTTP 400)', async () => {
      const res = await fetch(`${BASE_URL}/api/edoreczenia/incoming`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ messageId: 'ONLY-ID' })
      });

      expect(res.status).toBe(400);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error).toContain('jest wymagane');
    });

    test('GET /api/edoreczenia — lista zarejestrowanych pism ADE z wyliczonymi terminami (HTTP 200)', async () => {
      await fetch(`${BASE_URL}/api/edoreczenia/incoming`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          messageId: 'REST-LIST-001',
          sender: 'US Nysa',
          recipient: 'Biuro',
          subject: 'Pismo do listy',
          caseReference: 'LST-01'
        })
      });

      const res = await fetch(`${BASE_URL}/api/edoreczenia`, {
        headers: getHeaders
      });

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(Array.isArray(data.messages)).toBe(true);
      expect(data.messages.length).toBeGreaterThanOrEqual(1);
      expect(data.stats).toBeDefined();
    });

    test('POST /api/edoreczenia/:id/upd — manualne podpisanie UPD (HTTP 200)', async () => {
      // Rejestracja awizo
      const regRes = await fetch(`${BASE_URL}/api/edoreczenia/incoming`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          messageId: 'REST-SIGN-001',
          sender: 'US Opole',
          recipient: 'Biuro',
          subject: 'Pismo do manualnego odebrania',
          caseReference: 'MAN-77',
          proceduralDaysLimit: 7
        })
      });
      const regData = await regRes.json() as any;
      const messageId = regData.message.messageId;

      // Manualne odebranie i wygenerowanie UPD
      const updRes = await fetch(`${BASE_URL}/api/edoreczenia/${messageId}/upd`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          signedBy: 'Jarosław Konik',
          signedAt: '2026-11-19T10:00:00.000Z'
        })
      });

      expect(updRes.status).toBe(200);
      const updData = await updRes.json() as any;
      expect(updData.success).toBe(true);
      expect(updData.message.status).toBe('ODEBRANE_UPD');
      expect(updData.message.updReceived).toBe(true);
      expect(updData.message.signedBy).toBe('Jarosław Konik');
      expect(updData.message.proceduralDeadlineAt).toBe('2026-11-26T10:00:00.000Z');
    });

    test('POST /api/edoreczenia/:id/upd — brak signedBy zwraca HTTP 400', async () => {
      await fetch(`${BASE_URL}/api/edoreczenia/incoming`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          messageId: 'REST-SIGN-NO-SIGNER',
          sender: 'US',
          recipient: 'Biuro',
          subject: 'Test brak podpisującego',
          caseReference: 'NO-SIGN'
        })
      });

      const res = await fetch(`${BASE_URL}/api/edoreczenia/REST-SIGN-NO-SIGNER/upd`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({})
      });

      expect(res.status).toBe(400);
      const data = await res.json() as any;
      expect(data.error).toContain('signedBy');
    });

    test('POST /api/edoreczenia/:id/upd — próba powtórnego podpisania zwraca HTTP 409', async () => {
      await fetch(`${BASE_URL}/api/edoreczenia/incoming`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          messageId: 'REST-SIGN-DOUBLE',
          sender: 'US',
          recipient: 'Biuro',
          subject: 'Pismo do podwójnego odbioru',
          caseReference: 'DBL-01'
        })
      });

      const firstUpd = await fetch(`${BASE_URL}/api/edoreczenia/REST-SIGN-DOUBLE/upd`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ signedBy: 'Jarosław Konik' })
      });
      expect(firstUpd.status).toBe(200);

      const secondUpd = await fetch(`${BASE_URL}/api/edoreczenia/REST-SIGN-DOUBLE/upd`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ signedBy: 'Inny Pracownik' })
      });

      expect(secondUpd.status).toBe(409);
      const data = await secondUpd.json() as any;
      expect(data.error).toContain('zostało już wcześniej odebrane');
    });

    test('GET /api/edoreczenia/deadlines — endpoint alertów o terminach (HTTP 200)', async () => {
      const res = await fetch(`${BASE_URL}/api/edoreczenia/deadlines`, {
        headers: getHeaders
      });

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(Array.isArray(data.deadlines)).toBe(true);
      expect(data.timestamp).toBeDefined();
      expect(data.stats).toBeDefined();
    });

    test('GET /api/edoreczenia/:id — pobranie szczegółów pojedynczego pisma (HTTP 200 i 404)', async () => {
      await fetch(`${BASE_URL}/api/edoreczenia/incoming`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          messageId: 'REST-GET-SINGLE',
          sender: 'Izba Administracji Skarbowej',
          recipient: 'Biuro',
          subject: 'Szczegóły pisma',
          caseReference: 'SGL-01'
        })
      });

      const resOk = await fetch(`${BASE_URL}/api/edoreczenia/REST-GET-SINGLE`, {
        headers: getHeaders
      });
      expect(resOk.status).toBe(200);
      const dataOk = await resOk.json() as any;
      expect(dataOk.message.messageId).toBe('REST-GET-SINGLE');

      const resNotFound = await fetch(`${BASE_URL}/api/edoreczenia/UNKNOWN-ID-XYZ`, {
        headers: getHeaders
      });
      expect(resNotFound.status).toBe(404);
    });

    test('W-08 Endpoints: POST /receive, GET /messages, POST /confirm-upd, GET /messages/:id', async () => {
      // 1. POST /api/edoreczenia/messages/receive — rejestracja awizo z Urzędu Skarbowego
      const receiveRes = await fetch(`${BASE_URL}/api/edoreczenia/messages/receive`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          messageId: 'ADE-US-W08-TEST-001',
          sender: 'Urząd Skarbowy w Nysie (AE:PL-12345-67890-ABCDE)',
          recipient: 'Biuro Rachunkowe Jarosław Konik (AE:PL-98765-43210-ZYXWV)',
          subject: 'Zawiadomienie o wszczęciu czynności sprawdzających VAT-7',
          caseReference: 'US-Nysa.410.55.2026',
          receivedAt: '2026-11-19T04:00:00.000Z',
          proceduralDaysLimit: 14,
          content: 'Treść urzędowa zawiadomienia ADE'
        })
      });

      expect(receiveRes.status).toBe(201);
      const receiveData = await receiveRes.json() as any;
      expect(receiveData.success).toBe(true);
      expect(receiveData.message.messageId).toBe('ADE-US-W08-TEST-001');
      expect(receiveData.message.status).toBe('RECEIVED');
      expect(receiveData.message.updReceived).toBe(false);
      expect(receiveData.message.fictionDeadlineAt).toBe('2026-12-03T04:00:00.000Z');

      // 2. GET /api/edoreczenia/messages — odpytanie listy pism z terminami
      const listRes = await fetch(`${BASE_URL}/api/edoreczenia/messages`, {
        headers: getHeaders
      });
      expect(listRes.status).toBe(200);
      const listData = await listRes.json() as any;
      expect(listData.success).toBe(true);
      const found = listData.messages.find((m: any) => m.messageId === 'ADE-US-W08-TEST-001');
      expect(found).toBeDefined();
      expect(found.fictionDeadlineAt).toBe('2026-12-03T04:00:00.000Z');

      // 3. POST /api/edoreczenia/messages/:id/confirm-upd — potwierdzenie odbioru (UPD)
      const confirmRes = await fetch(`${BASE_URL}/api/edoreczenia/messages/ADE-US-W08-TEST-001/confirm-upd`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          signedBy: 'Jarosław Konik (Doradca Podatkowy)',
          signedAt: '2026-11-19T05:00:00.000Z',
          notes: 'UPD podpisane po celowej decyzji doradcy'
        })
      });
      expect(confirmRes.status).toBe(200);
      const confirmData = await confirmRes.json() as any;
      expect(confirmData.success).toBe(true);
      expect(confirmData.message.status).toBe('CONFIRMED');
      expect(confirmData.message.updReceived).toBe(true);
      expect(confirmData.message.upd_received).toBe(true);
      expect(confirmData.message.signedBy).toBe('Jarosław Konik (Doradca Podatkowy)');
      expect(confirmData.message.effectiveDeliveryAt).toBe('2026-11-19T05:00:00.000Z');
      expect(confirmData.message.proceduralDeadlineAt).toBe('2026-12-03T05:00:00.000Z');

      // 4. GET /api/edoreczenia/messages/:id — pobranie potwierdzonego pisma
      const getRes = await fetch(`${BASE_URL}/api/edoreczenia/messages/ADE-US-W08-TEST-001`, {
        headers: getHeaders
      });
      expect(getRes.status).toBe(200);
      const getData = await getRes.json() as any;
      expect(getData.success).toBe(true);
      expect(getData.message.status).toBe('CONFIRMED');
      expect(getData.message.updReceived).toBe(true);

      // 5. Próba ponownego potwierdzenia UPD musi zwrócić HTTP 409
      const doubleConfirmRes = await fetch(`${BASE_URL}/api/edoreczenia/messages/ADE-US-W08-TEST-001/confirm-upd`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          signedBy: 'Inny Pracownik'
        })
      });
      expect(doubleConfirmRes.status).toBe(409);
    });
  });
});
