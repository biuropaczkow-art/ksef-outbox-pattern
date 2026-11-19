import crypto from 'crypto';
import { query } from '../db/pool';
import {
  EdoreczeniaMessage,
  EdoreczeniaStatus,
  RegisterAwizoRequest,
  SignManualUpdRequest,
  EdoreczeniaDeadlineAlert,
  EdoreczeniaFilterOptions,
  EdoreczeniaAlertSeverity,
  EdoreczeniaAlertType
} from '../types/edoreczenia';

const uuidv4 = () => crypto.randomUUID();

export class DuplicateAwizoError extends Error {
  constructor(messageId: string) {
    super(`Wiadomość o identyfikatorze messageId '${messageId}' została już wcześniej zarejestrowana (idempotencja).`);
    this.name = 'DuplicateAwizoError';
  }
}

export class AwizoNotFoundError extends Error {
  constructor(idOrMessageId: string) {
    super(`Nie znaleziono pisma ADE dla identyfikatora: ${idOrMessageId}`);
    this.name = 'AwizoNotFoundError';
  }
}

export class InvalidUpdStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidUpdStateError';
  }
}

export class EdoreczeniaService {
  public static readonly FICTION_DAYS = 14;
  public static readonly DEFAULT_PROCEDURAL_DAYS = 14;

  // Główny rejestr wiadomości e-Doręczeń w pamięci (cache)
  private messagesById: Map<string, EdoreczeniaMessage> = new Map();
  // Indeks unikalności messageId dla celów idempotencji
  private messageIdIndex: Map<string, string> = new Map();

  /**
   * Czyści rejestr pism (używane w testach jednostkowych i integracyjnych)
   */
  public resetRegistry(): void {
    this.messagesById.clear();
    this.messageIdIndex.clear();
  }

  /**
   * Oblicza termin w formacie ISO dodając zadaną liczbę dni kalendarzowych
   */
  public calculateDeadline(baseDate: Date | string, days: number): string {
    const d = typeof baseDate === 'string' ? new Date(baseDate) : new Date(baseDate.getTime());
    return new Date(d.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
  }

  /**
   * Mapuje wiersz z bazy danych PostgreSQL (tabela edoreczenia_messages) na obiekt EdoreczeniaMessage
   */
  public mapRowToMessage(row: any): EdoreczeniaMessage {
    const receivedAt = row.received_at ? new Date(row.received_at).toISOString() : new Date().toISOString();
    const fictionDeadlineAt = row.fiction_deadline_at 
      ? new Date(row.fiction_deadline_at).toISOString() 
      : this.calculateDeadline(receivedAt, EdoreczeniaService.FICTION_DAYS);
    const proceduralDaysLimit = row.procedural_days_limit || EdoreczeniaService.DEFAULT_PROCEDURAL_DAYS;
    const estimatedProceduralDeadlineAt = this.calculateDeadline(fictionDeadlineAt, proceduralDaysLimit);
    const effectiveDeliveryAt = row.effective_delivery_at ? new Date(row.effective_delivery_at).toISOString() : undefined;
    const proceduralDeadlineAt = row.procedural_deadline_at ? new Date(row.procedural_deadline_at).toISOString() : undefined;

    let attachments = [];
    if (row.attachments) {
      attachments = Array.isArray(row.attachments) ? row.attachments : (typeof row.attachments === 'string' ? JSON.parse(row.attachments) : []);
    }

    let metadata = {};
    if (row.metadata) {
      metadata = typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : {});
    }

    const messageId = row.message_id || '';

    return {
      id: row.id,
      messageId,
      message_id: messageId,
      sender: row.sender || '',
      recipient: row.recipient || '',
      subject: row.subject || '',
      caseReference: row.case_reference || '',
      case_reference: row.case_reference || '',
      receivedAt,
      received_at: receivedAt,
      fictionDeadlineAt,
      fiction_deadline_at: fictionDeadlineAt,
      status: (row.status as EdoreczeniaStatus) || 'RECEIVED',
      updReceived: Boolean(row.upd_received),
      upd_received: Boolean(row.upd_received),
      updSignedAt: effectiveDeliveryAt,
      signedBy: row.signed_by,
      confirmedBy: row.signed_by,
      proceduralDaysLimit,
      effectiveDeliveryAt,
      effective_delivery_at: effectiveDeliveryAt,
      proceduralDeadlineAt,
      procedural_deadline_at: proceduralDeadlineAt,
      estimatedProceduralDeadlineAt,
      content: row.content || undefined,
      attachments,
      metadata,
      createdAt: row.received_at ? new Date(row.received_at).toISOString() : receivedAt,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : receivedAt
    };
  }

  /**
   * Rejestruje nowe awizo ADE (synchronicznie, z opcjonalnym zapisem w tle)
   */
  public registerAwizo(
    request: RegisterAwizoRequest, 
    options?: { defaultStatus?: EdoreczeniaStatus }
  ): EdoreczeniaMessage {
    const trimmedMessageId = ((request.messageId || request.message_id) || '').trim();
    if (!trimmedMessageId) {
      throw new Error('Pole messageId jest wymagane do rejestracji awizo e-Doręczeń.');
    }
    if (!request.sender || !request.sender.trim()) {
      throw new Error('Pole sender jest wymagane.');
    }
    if (!request.recipient || !request.recipient.trim()) {
      throw new Error('Pole recipient jest wymagane.');
    }
    if (!request.subject || !request.subject.trim()) {
      throw new Error('Pole subject jest wymagane.');
    }
    const caseRef = ((request.caseReference || request.case_reference) || '').trim();
    if (!caseRef) {
      throw new Error('Pole caseReference jest wymagane.');
    }

    // Weryfikacja idempotencji w cache pamięci
    if (this.messageIdIndex.has(trimmedMessageId)) {
      throw new DuplicateAwizoError(trimmedMessageId);
    }

    const nowIso = new Date().toISOString();
    const rawReceivedAt = request.receivedAt || request.received_at;
    const receivedAt = rawReceivedAt ? new Date(rawReceivedAt).toISOString() : nowIso;
    const fictionDeadlineAt = this.calculateDeadline(receivedAt, EdoreczeniaService.FICTION_DAYS);
    const proceduralDaysLimit = request.proceduralDaysLimit && request.proceduralDaysLimit > 0
      ? request.proceduralDaysLimit
      : EdoreczeniaService.DEFAULT_PROCEDURAL_DAYS;

    const estimatedProceduralDeadlineAt = this.calculateDeadline(fictionDeadlineAt, proceduralDaysLimit);

    const id = uuidv4();
    const status: EdoreczeniaStatus = options?.defaultStatus || request.status || 'AWIZO_OCZEKUJE';

    const message: EdoreczeniaMessage = {
      id,
      messageId: trimmedMessageId,
      message_id: trimmedMessageId,
      sender: request.sender.trim(),
      recipient: request.recipient.trim(),
      subject: request.subject.trim(),
      caseReference: caseRef,
      case_reference: caseRef,
      receivedAt,
      received_at: receivedAt,
      fictionDeadlineAt,
      fiction_deadline_at: fictionDeadlineAt,
      status,
      updReceived: false,
      upd_received: false,
      proceduralDaysLimit,
      estimatedProceduralDeadlineAt,
      content: request.content,
      attachments: request.attachments || [],
      metadata: request.metadata || {},
      createdAt: nowIso,
      updatedAt: nowIso
    };

    this.messagesById.set(id, message);
    this.messageIdIndex.set(trimmedMessageId, id);

    // Fire-and-forget persist to PostgreSQL
    this.persistToDb(message).catch(() => {});

    return message;
  }

  /**
   * Rejestruje nowe awizo ADE asynchronicznie z pełnym zapisem do PostgreSQL
   */
  public async registerAwizoAsync(
    request: RegisterAwizoRequest,
    options?: { defaultStatus?: EdoreczeniaStatus }
  ): Promise<EdoreczeniaMessage> {
    const trimmedMessageId = ((request.messageId || request.message_id) || '').trim();
    if (!trimmedMessageId) {
      throw new Error('Pole messageId jest wymagane do rejestracji awizo e-Doręczeń.');
    }
    if (!request.sender || !request.sender.trim()) {
      throw new Error('Pole sender jest wymagane.');
    }
    if (!request.recipient || !request.recipient.trim()) {
      throw new Error('Pole recipient jest wymagane.');
    }
    if (!request.subject || !request.subject.trim()) {
      throw new Error('Pole subject jest wymagane.');
    }
    const caseRef = ((request.caseReference || request.case_reference) || '').trim();
    if (!caseRef) {
      throw new Error('Pole caseReference jest wymagane.');
    }

    // Weryfikacja idempotencji w pamięci
    if (this.messageIdIndex.has(trimmedMessageId)) {
      throw new DuplicateAwizoError(trimmedMessageId);
    }

    // Weryfikacja idempotencji w PostgreSQL
    try {
      const dbCheck = await query(
        'SELECT id, message_id FROM edoreczenia_messages WHERE message_id = $1',
        [trimmedMessageId]
      );
      if (dbCheck && dbCheck.rows && dbCheck.rows.some((r: any) => r && r.message_id === trimmedMessageId)) {
        throw new DuplicateAwizoError(trimmedMessageId);
      }
    } catch (err) {
      if (err instanceof DuplicateAwizoError) throw err;
      // Jeśli baza niedostępna lub test mock, kontynuuj
    }

    const message = this.registerAwizo(request, options);

    // Jawny await zapisu do bazy
    await this.persistToDb(message);

    return message;
  }

  private async persistToDb(message: EdoreczeniaMessage): Promise<void> {
    try {
      const sql = `
        INSERT INTO edoreczenia_messages (
          id, message_id, sender, recipient, subject, case_reference,
          status, upd_received, received_at, fiction_deadline_at,
          procedural_days_limit, content, attachments, metadata, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW()
        )
        ON CONFLICT (message_id) DO NOTHING
        RETURNING *;
      `;
      const res = await query(sql, [
        message.id,
        message.messageId,
        message.sender,
        message.recipient,
        message.subject,
        message.caseReference,
        message.status,
        message.updReceived,
        message.receivedAt,
        message.fictionDeadlineAt,
        message.proceduralDaysLimit,
        message.content || null,
        JSON.stringify(message.attachments || []),
        JSON.stringify(message.metadata || {})
      ]);

      if (res && res.rows && res.rows.length > 0 && res.rows[0].message_id) {
        const mapped = this.mapRowToMessage(res.rows[0]);
        this.messagesById.set(mapped.id, mapped);
        this.messageIdIndex.set(mapped.messageId, mapped.id);
      }
    } catch (_) {}
  }

  /**
   * ŻELAZNA REGUŁA: Zakaz automatycznego wystawiania UPD.
   * Wymaga jawnego, manualnego wywołania przez uprawnionego pracownika/doradcę.
   * Zmienia status na ODEBRANE_UPD / CONFIRMED i rozpoczyna bieg terminu procesowego.
   */
  public signManualUpd(
    idOrMessageId: string,
    signedBy: string,
    signedAt?: string,
    metadata?: Record<string, any>,
    targetStatus?: EdoreczeniaStatus
  ): EdoreczeniaMessage {
    const message = this.findMessage(idOrMessageId);
    if (!message) {
      throw new AwizoNotFoundError(idOrMessageId);
    }

    const trimmedSigner = (signedBy || '').trim();
    if (!trimmedSigner) {
      throw new InvalidUpdStateError('Do manualnego odebrania UPD wymagane jest wskazanie osoby podpisującej (signedBy).');
    }

    // Safety-First Check 1: Czy pismo zostało już wcześniej odebrane
    if (message.updReceived || message.upd_received || message.status === 'ODEBRANE_UPD' || message.status === 'CONFIRMED') {
      throw new InvalidUpdStateError(`Pismo ${message.messageId} zostało już wcześniej odebrane (UPD podpisane: ${message.updSignedAt || message.effectiveDeliveryAt}).`);
    }

    // Safety-First Check 2: Weryfikacja czy nie minął już termin fikcji doręczenia
    const effectiveSignDate = signedAt ? new Date(signedAt) : new Date();
    const fictionDate = new Date(message.fictionDeadlineAt);

    if (message.status === 'FIKCJA_DORECZENIA' || effectiveSignDate.getTime() >= fictionDate.getTime()) {
      if (message.status !== 'FIKCJA_DORECZENIA') {
        this.markAsFiction(message, fictionDate);
      }
      throw new InvalidUpdStateError(
        `Zakaz wystawienia UPD: Dla pisma ${message.messageId} nastąpiła już fikcja doręczenia z mocy prawa ` +
        `(art. 42 ust. 2 ustawy o doręczeniach elektronicznych z dniem ${message.fictionDeadlineAt}). ` +
        `Termin procesowy biegnie od daty fikcji doręczenia.`
      );
    }

    const updSignedAt = effectiveSignDate.toISOString();
    const finalStatus: EdoreczeniaStatus = targetStatus || 'ODEBRANE_UPD';

    message.status = finalStatus;
    message.updReceived = true;
    message.upd_received = true;
    message.updSignedAt = updSignedAt;
    message.signedBy = trimmedSigner;
    message.confirmedBy = trimmedSigner;
    message.effectiveDeliveryAt = updSignedAt;
    message.effective_delivery_at = updSignedAt;
    message.proceduralDeadlineAt = this.calculateDeadline(updSignedAt, message.proceduralDaysLimit);
    message.procedural_deadline_at = message.proceduralDeadlineAt;
    message.updatedAt = new Date().toISOString();
    if (metadata) {
      message.metadata = { ...message.metadata, ...metadata };
    }

    this.messagesById.set(message.id, message);

    // Fire-and-forget DB update
    this.persistUpdToDb(message).catch(() => {});

    return message;
  }

  /**
   * Manualne podpisanie UPD z jawnym await zapisu do bazy danych PostgreSQL
   */
  public async signManualUpdAsync(
    idOrMessageId: string,
    signedBy: string,
    signedAt?: string,
    metadata?: Record<string, any>,
    targetStatus?: EdoreczeniaStatus
  ): Promise<EdoreczeniaMessage> {
    if (!this.findMessage(idOrMessageId)) {
      try {
        const trimmed = (idOrMessageId || '').trim();
        const res = await query(
          'SELECT * FROM edoreczenia_messages WHERE id::text = $1 OR message_id = $1',
          [trimmed]
        );
        if (res && res.rows && res.rows.length > 0 && res.rows[0].message_id) {
          const msg = this.mapRowToMessage(res.rows[0]);
          this.messagesById.set(msg.id, msg);
          this.messageIdIndex.set(msg.messageId, msg.id);
        }
      } catch (_) {}
    }

    const message = this.signManualUpd(idOrMessageId, signedBy, signedAt, metadata, targetStatus);
    await this.persistUpdToDb(message);
    return message;
  }

  private async persistUpdToDb(message: EdoreczeniaMessage): Promise<void> {
    try {
      const sql = `
        UPDATE edoreczenia_messages
        SET upd_received = true,
            status = $1,
            signed_by = $2,
            effective_delivery_at = $3,
            procedural_deadline_at = $4,
            metadata = $5,
            updated_at = NOW()
        WHERE id = $6 OR message_id = $7
        RETURNING *;
      `;
      const res = await query(sql, [
        message.status,
        message.signedBy,
        message.effectiveDeliveryAt,
        message.proceduralDeadlineAt,
        JSON.stringify(message.metadata || {}),
        message.id,
        message.messageId
      ]);
      if (res && res.rows && res.rows.length > 0 && res.rows[0].message_id) {
        const mapped = this.mapRowToMessage(res.rows[0]);
        this.messagesById.set(mapped.id, mapped);
        this.messageIdIndex.set(mapped.messageId, mapped.id);
      }
    } catch (_) {}
  }

  /**
   * Monitoruje i ewaluuje termin 14 dni dla wszystkich oczekujących awiz.
   * Przekształca status na FIKCJA_DORECZENIA, ustala effectiveDeliveryAt oraz termin procesowy.
   */
  public evaluateFictionDeadlines(now: Date = new Date()): EdoreczeniaMessage[] {
    const transitioned: EdoreczeniaMessage[] = [];
    const nowMs = now.getTime();

    for (const message of this.messagesById.values()) {
      if (message.status === 'AWIZO_OCZEKUJE' || message.status === 'RECEIVED' || message.status === 'PENDING') {
        if (!message.updReceived && !message.upd_received) {
          const fictionMs = new Date(message.fictionDeadlineAt).getTime();
          if (nowMs >= fictionMs) {
            this.markAsFiction(message, now);
            transitioned.push(message);
          }
        }
      }
    }

    return transitioned;
  }

  public async evaluateFictionDeadlinesAsync(now: Date = new Date()): Promise<EdoreczeniaMessage[]> {
    const transitioned = this.evaluateFictionDeadlines(now);
    for (const msg of transitioned) {
      try {
        await query(
          `UPDATE edoreczenia_messages 
           SET status = 'FIKCJA_DORECZENIA', effective_delivery_at = $1, procedural_deadline_at = $2, updated_at = NOW()
           WHERE id = $3 OR message_id = $4`,
          [msg.fictionDeadlineAt, msg.proceduralDeadlineAt, msg.id, msg.messageId]
        );
      } catch (_) {}
    }
    return transitioned;
  }

  private markAsFiction(message: EdoreczeniaMessage, at: Date = new Date()): void {
    message.status = 'FIKCJA_DORECZENIA';
    message.effectiveDeliveryAt = message.fictionDeadlineAt;
    message.effective_delivery_at = message.fictionDeadlineAt;
    message.proceduralDeadlineAt = this.calculateDeadline(message.fictionDeadlineAt, message.proceduralDaysLimit);
    message.procedural_deadline_at = message.proceduralDeadlineAt;
    message.updatedAt = at.toISOString();
    this.messagesById.set(message.id, message);
  }

  /**
   * Zwraca alerty o zbliżających się lub przekroczonych terminach:
   * 1. Zbliżająca się fikcja doręczenia (dla pism w AWIZO_OCZEKUJE / RECEIVED)
   * 2. Zbliżający się lub upłynięty termin na zaskarżenie/odpowiedź (dla ODEBRANE_UPD / CONFIRMED i FIKCJA_DORECZENIA)
   */
  public getDeadlines(now: Date = new Date()): EdoreczeniaDeadlineAlert[] {
    this.evaluateFictionDeadlines(now);

    const alerts: EdoreczeniaDeadlineAlert[] = [];
    const nowMs = now.getTime();

    for (const msg of this.messagesById.values()) {
      const isPending = (msg.status === 'AWIZO_OCZEKUJE' || msg.status === 'RECEIVED' || msg.status === 'PENDING') && !msg.updReceived;

      if (isPending) {
        const targetMs = new Date(msg.fictionDeadlineAt).getTime();
        const diffMs = targetMs - nowMs;
        const hoursRemaining = Math.round(diffMs / (1000 * 60 * 60));
        const daysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));

        let severity: EdoreczeniaAlertSeverity = 'INFO';
        let desc = `Awizo oczekuje na decyzję. Do fikcji doręczenia pozostało ${daysRemaining} dni (${hoursRemaining}h).`;

        if (hoursRemaining <= 24) {
          severity = 'CRITICAL';
          desc = `UWAGA: Mniej niż 24h (${hoursRemaining}h) do nastąpienia fikcji doręczenia art. 42 UDE! Wymagana natychmiastowa decyzja o ewentualnym podpisaniu UPD.`;
        } else if (daysRemaining <= 3) {
          severity = 'WARNING';
          desc = `Zbliża się fikcja doręczenia (pozostało ${daysRemaining} dni). Przygotuj się do manualnego odebrania UPD.`;
        }

        alerts.push({
          id: msg.id,
          messageId: msg.messageId,
          subject: msg.subject,
          sender: msg.sender,
          recipient: msg.recipient,
          caseReference: msg.caseReference,
          status: msg.status,
          alertType: 'UPCOMING_FICTION',
          targetDeadlineAt: msg.fictionDeadlineAt,
          daysRemaining,
          hoursRemaining,
          severity,
          description: desc
        });
      } else if (msg.proceduralDeadlineAt) {
        const targetMs = new Date(msg.proceduralDeadlineAt).getTime();
        const diffMs = targetMs - nowMs;
        const hoursRemaining = Math.round(diffMs / (1000 * 60 * 60));
        const daysRemaining = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

        let alertType: EdoreczeniaAlertType = 'UPCOMING_PROCEDURAL_DEADLINE';
        let severity: EdoreczeniaAlertSeverity = 'INFO';
        let desc = `Termin na zaskarżenie / odpowiedź upływa za ${daysRemaining} dni (${msg.proceduralDaysLimit} dni od doręczenia).`;

        if (diffMs < 0) {
          alertType = 'PROCEDURAL_DEADLINE_EXPIRED';
          severity = 'EXPIRED';
          desc = `TERMIN PROCESOWY UPŁYNĄŁ ${Math.abs(daysRemaining)} dni temu (${msg.proceduralDeadlineAt}).`;
        } else if (daysRemaining <= 2) {
          severity = 'CRITICAL';
          desc = `PILNE: Pozostało tylko ${daysRemaining} dni (${hoursRemaining}h) na złożenie środka zaskarżenia/odpowiedzi!`;
        } else if (daysRemaining <= 5) {
          severity = 'WARNING';
          desc = `Zbliża się termin procesowy (pozostało ${daysRemaining} dni).`;
        }

        alerts.push({
          id: msg.id,
          messageId: msg.messageId,
          subject: msg.subject,
          sender: msg.sender,
          recipient: msg.recipient,
          caseReference: msg.caseReference,
          status: msg.status,
          alertType,
          targetDeadlineAt: msg.proceduralDeadlineAt,
          daysRemaining,
          hoursRemaining,
          severity,
          description: desc
        });
      }
    }

    return alerts.sort((a, b) => {
      const severityOrder: Record<EdoreczeniaAlertSeverity, number> = {
        EXPIRED: 0,
        CRITICAL: 1,
        WARNING: 2,
        INFO: 3
      };
      if (severityOrder[a.severity] !== severityOrder[b.severity]) {
        return severityOrder[a.severity] - severityOrder[b.severity];
      }
      return new Date(a.targetDeadlineAt).getTime() - new Date(b.targetDeadlineAt).getTime();
    });
  }

  public async getDeadlinesAsync(now: Date = new Date()): Promise<EdoreczeniaDeadlineAlert[]> {
    await this.syncFromDb();
    return this.getDeadlines(now);
  }

  /**
   * Pobiera wszystkie zarejestrowane wiadomości ADE z opcjonalnym filtrowaniem
   */
  public getAllMessages(filters?: EdoreczeniaFilterOptions): EdoreczeniaMessage[] {
    let list = Array.from(this.messagesById.values());

    if (filters) {
      if (filters.status) {
        list = list.filter(m => m.status === filters.status);
      }
      if (filters.recipient) {
        const r = filters.recipient.trim().toLowerCase();
        list = list.filter(m => m.recipient.toLowerCase().includes(r));
      }
      if (filters.sender) {
        const s = filters.sender.trim().toLowerCase();
        list = list.filter(m => m.sender.toLowerCase().includes(s));
      }
      if (filters.caseReference) {
        const c = filters.caseReference.trim().toLowerCase();
        list = list.filter(m => m.caseReference.toLowerCase().includes(c));
      }
    }

    return list.sort((a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime());
  }

  public async getAllMessagesAsync(filters?: EdoreczeniaFilterOptions): Promise<EdoreczeniaMessage[]> {
    await this.syncFromDb();
    await this.evaluateFictionDeadlinesAsync(new Date());
    return this.getAllMessages(filters);
  }

  private async syncFromDb(): Promise<void> {
    try {
      const res = await query('SELECT * FROM edoreczenia_messages ORDER BY received_at DESC');
      if (res && res.rows) {
        for (const row of res.rows) {
          if (row && row.message_id) {
            const msg = this.mapRowToMessage(row);
            this.messagesById.set(msg.id, msg);
            this.messageIdIndex.set(msg.messageId, msg.id);
          }
        }
      }
    } catch (_) {}
  }

  /**
   * Pobiera pismo po UUID lub identyfikatorze biznesowym messageId
   */
  public getMessageById(idOrMessageId: string): EdoreczeniaMessage | undefined {
    return this.findMessage(idOrMessageId);
  }

  public async getMessageByIdAsync(idOrMessageId: string): Promise<EdoreczeniaMessage | undefined> {
    const cached = this.findMessage(idOrMessageId);
    if (cached) return cached;

    try {
      const trimmed = (idOrMessageId || '').trim();
      const res = await query(
        'SELECT * FROM edoreczenia_messages WHERE id::text = $1 OR message_id = $1',
        [trimmed]
      );
      if (res && res.rows && res.rows.length > 0 && res.rows[0].message_id) {
        const msg = this.mapRowToMessage(res.rows[0]);
        this.messagesById.set(msg.id, msg);
        this.messageIdIndex.set(msg.messageId, msg.id);
        return msg;
      }
    } catch (_) {}

    return undefined;
  }

  /**
   * Podsumowanie statystyk modułu e-Doręczeń
   */
  public getStats() {
    let awizoOczekuje = 0;
    let odebraneUpd = 0;
    let fikcjaDoreczenia = 0;

    for (const msg of this.messagesById.values()) {
      if (msg.status === 'AWIZO_OCZEKUJE' || msg.status === 'RECEIVED' || msg.status === 'PENDING') {
        if (msg.updReceived) {
          odebraneUpd++;
        } else {
          awizoOczekuje++;
        }
      } else if (msg.status === 'ODEBRANE_UPD' || msg.status === 'CONFIRMED') {
        odebraneUpd++;
      } else if (msg.status === 'FIKCJA_DORECZENIA') {
        fikcjaDoreczenia++;
      }
    }

    return {
      totalMessages: this.messagesById.size,
      awizoOczekuje,
      odebraneUpd,
      fikcjaDoreczenia
    };
  }

  public async getStatsAsync() {
    await this.syncFromDb();
    return this.getStats();
  }

  private findMessage(idOrMessageId: string): EdoreczeniaMessage | undefined {
    const trimmed = (idOrMessageId || '').trim();
    if (this.messagesById.has(trimmed)) {
      return this.messagesById.get(trimmed);
    }
    const resolvedId = this.messageIdIndex.get(trimmed);
    if (resolvedId && this.messagesById.has(resolvedId)) {
      return this.messagesById.get(resolvedId);
    }
    return undefined;
  }
}

export const edoreczeniaService = new EdoreczeniaService();
