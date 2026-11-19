import crypto from 'crypto';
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
  private static readonly FICTION_DAYS = 14;
  private static readonly DEFAULT_PROCEDURAL_DAYS = 14;

  // Główny rejestr wiadomości e-Doręczeń w pamięci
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
   * Rejestruje nowe awizo ADE z weryfikacją idempotencji (unikalności messageId)
   * Zgodnie z art. 42 ustawy o doręczeniach elektronicznych ustala 14-dniowy termin fikcji doręczenia.
   */
  public registerAwizo(request: RegisterAwizoRequest): EdoreczeniaMessage {
    const trimmedMessageId = (request.messageId || '').trim();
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
    if (!request.caseReference || !request.caseReference.trim()) {
      throw new Error('Pole caseReference jest wymagane.');
    }

    // Weryfikacja idempotencji
    if (this.messageIdIndex.has(trimmedMessageId)) {
      throw new DuplicateAwizoError(trimmedMessageId);
    }

    const nowIso = new Date().toISOString();
    const receivedAt = request.receivedAt ? new Date(request.receivedAt).toISOString() : nowIso;
    const fictionDeadlineAt = this.calculateDeadline(receivedAt, EdoreczeniaService.FICTION_DAYS);
    const proceduralDaysLimit = request.proceduralDaysLimit && request.proceduralDaysLimit > 0
      ? request.proceduralDaysLimit
      : EdoreczeniaService.DEFAULT_PROCEDURAL_DAYS;

    const estimatedProceduralDeadlineAt = this.calculateDeadline(fictionDeadlineAt, proceduralDaysLimit);

    const id = uuidv4();
    const message: EdoreczeniaMessage = {
      id,
      messageId: trimmedMessageId,
      sender: request.sender.trim(),
      recipient: request.recipient.trim(),
      subject: request.subject.trim(),
      caseReference: request.caseReference.trim(),
      receivedAt,
      fictionDeadlineAt,
      status: 'AWIZO_OCZEKUJE',
      updReceived: false,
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

    return message;
  }

  /**
   * ŻELAZNA REGUŁA: Zakaz automatycznego wystawiania UPD.
   * Wymaga jawnego, manualnego wywołania przez uprawnionego pracownika/doradcę.
   * Zmienia status na ODEBRANE_UPD i rozpoczyna bieg terminu procesowego.
   */
  public signManualUpd(
    idOrMessageId: string,
    signedBy: string,
    signedAt?: string,
    metadata?: Record<string, any>
  ): EdoreczeniaMessage {
    const message = this.findMessage(idOrMessageId);
    if (!message) {
      throw new AwizoNotFoundError(idOrMessageId);
    }

    const trimmedSigner = (signedBy || '').trim();
    if (!trimmedSigner) {
      throw new InvalidUpdStateError('Do manualnego odebrania UPD wymagane jest wskazanie osoby podpisującej (signedBy).');
    }

    // Jeśli pismo zostało już odebrane
    if (message.status === 'ODEBRANE_UPD') {
      throw new InvalidUpdStateError(`Pismo ${message.messageId} zostało już wcześniej odebrane (UPD podpisane: ${message.updSignedAt}).`);
    }

    // Weryfikacja czy nie minął już termin fikcji doręczenia
    const effectiveSignDate = signedAt ? new Date(signedAt) : new Date();
    const fictionDate = new Date(message.fictionDeadlineAt);

    if (message.status === 'FIKCJA_DORECZENIA' || effectiveSignDate.getTime() >= fictionDate.getTime()) {
      // Automatyczna aktualizacja statusu jeśli jeszcze nie został zmieniony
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
    message.status = 'ODEBRANE_UPD';
    message.updReceived = true;
    message.updSignedAt = updSignedAt;
    message.signedBy = trimmedSigner;
    message.effectiveDeliveryAt = updSignedAt;
    message.proceduralDeadlineAt = this.calculateDeadline(updSignedAt, message.proceduralDaysLimit);
    message.updatedAt = new Date().toISOString();
    if (metadata) {
      message.metadata = { ...message.metadata, ...metadata };
    }

    this.messagesById.set(message.id, message);
    return message;
  }

  /**
   * Monitoruje i ewaluuje termin 14 dni dla wszystkich oczekujących awiz.
   * Przekształca status na FIKCJA_DORECZENIA, ustala effectiveDeliveryAt oraz termin procesowy.
   */
  public evaluateFictionDeadlines(now: Date = new Date()): EdoreczeniaMessage[] {
    const transitioned: EdoreczeniaMessage[] = [];
    const nowMs = now.getTime();

    for (const message of this.messagesById.values()) {
      if (message.status === 'AWIZO_OCZEKUJE') {
        const fictionMs = new Date(message.fictionDeadlineAt).getTime();
        if (nowMs >= fictionMs) {
          this.markAsFiction(message, now);
          transitioned.push(message);
        }
      }
    }

    return transitioned;
  }

  private markAsFiction(message: EdoreczeniaMessage, at: Date = new Date()): void {
    message.status = 'FIKCJA_DORECZENIA';
    message.effectiveDeliveryAt = message.fictionDeadlineAt;
    message.proceduralDeadlineAt = this.calculateDeadline(message.fictionDeadlineAt, message.proceduralDaysLimit);
    message.updatedAt = at.toISOString();
    this.messagesById.set(message.id, message);
  }

  /**
   * Zwraca alerty o zbliżających się lub przekroczonych terminach:
   * 1. Zbliżająca się fikcja doręczenia (dla pism w AWIZO_OCZEKUJE)
   * 2. Zbliżający się lub upłynięty termin na zaskarżenie/odpowiedź (dla ODEBRANE_UPD i FIKCJA_DORECZENIA)
   */
  public getDeadlines(now: Date = new Date()): EdoreczeniaDeadlineAlert[] {
    // Najpierw wykonujemy ewaluację fikcji na dany moment czasu
    this.evaluateFictionDeadlines(now);

    const alerts: EdoreczeniaDeadlineAlert[] = [];
    const nowMs = now.getTime();

    for (const msg of this.messagesById.values()) {
      if (msg.status === 'AWIZO_OCZEKUJE') {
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

    // Sortowanie alertów: najbardziej krytyczne i najbliższe terminy na początku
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

    // Sortowanie od najnowszych
    return list.sort((a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime());
  }

  /**
   * Pobiera pismo po UUID lub identyfikatorze biznesowym messageId
   */
  public getMessageById(idOrMessageId: string): EdoreczeniaMessage | undefined {
    return this.findMessage(idOrMessageId);
  }

  /**
   * Podsumowanie statystyk modułu e-Doręczeń
   */
  public getStats() {
    let awizoOczekuje = 0;
    let odebraneUpd = 0;
    let fikcjaDoreczenia = 0;

    for (const msg of this.messagesById.values()) {
      if (msg.status === 'AWIZO_OCZEKUJE') awizoOczekuje++;
      else if (msg.status === 'ODEBRANE_UPD') odebraneUpd++;
      else if (msg.status === 'FIKCJA_DORECZENIA') fikcjaDoreczenia++;
    }

    return {
      totalMessages: this.messagesById.size,
      awizoOczekuje,
      odebraneUpd,
      fikcjaDoreczenia
    };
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
