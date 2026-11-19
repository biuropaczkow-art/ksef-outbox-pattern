export type EdoreczeniaStatus = 'AWIZO_OCZEKUJE' | 'ODEBRANE_UPD' | 'FIKCJA_DORECZENIA';

export interface EdoreczeniaAttachment {
  name: string;
  size?: number;
  hash?: string;
  contentType?: string;
}

export interface EdoreczeniaMessage {
  id: string;
  messageId: string;
  sender: string;
  recipient: string;
  subject: string;
  caseReference: string;
  receivedAt: string;          // ISO string - data wpłynięcia awizo na adres ADE
  fictionDeadlineAt: string;   // ISO string = receivedAt + 14 dni (art. 42 ustawy o doręczeniach elektronicznych)
  status: EdoreczeniaStatus;
  updReceived: boolean;        // true tylko po manualnym odebraniu i podpisaniu UPD
  updSignedAt?: string;        // ISO string chwili manualnego podpisania UPD
  signedBy?: string;           // Imię i nazwisko / rola osoby, która manualnie podpisała UPD
  proceduralDaysLimit: number; // liczba dni na zaskarżenie / odpowiedź (domyślnie 7 lub 14)
  effectiveDeliveryAt?: string;// ISO string - data formalnego doręczenia (z UPD lub z upływu 14 dni fikcji)
  proceduralDeadlineAt?: string;// ISO string - ostateczny termin na czynność procesową
  estimatedProceduralDeadlineAt?: string; // ISO string - prognozowany termin w przypadku fikcji doręczenia
  content?: string;
  attachments?: EdoreczeniaAttachment[];
  metadata?: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

export interface RegisterAwizoRequest {
  messageId: string;
  sender: string;
  recipient: string;
  subject: string;
  caseReference: string;
  receivedAt?: string;
  proceduralDaysLimit?: number; // domyślnie 14 lub 7
  content?: string;
  attachments?: EdoreczeniaAttachment[];
  metadata?: Record<string, any>;
}

export interface SignManualUpdRequest {
  signedBy: string;
  signedAt?: string;
  notes?: string;
  signatureMetadata?: Record<string, any>;
}

export type EdoreczeniaAlertSeverity = 'INFO' | 'WARNING' | 'CRITICAL' | 'EXPIRED';

export type EdoreczeniaAlertType = 
  | 'UPCOMING_FICTION'
  | 'FICTION_REACHED'
  | 'UPCOMING_PROCEDURAL_DEADLINE'
  | 'PROCEDURAL_DEADLINE_EXPIRED';

export interface EdoreczeniaDeadlineAlert {
  id: string;
  messageId: string;
  subject: string;
  sender: string;
  recipient: string;
  caseReference: string;
  status: EdoreczeniaStatus;
  alertType: EdoreczeniaAlertType;
  targetDeadlineAt: string;
  daysRemaining: number;
  hoursRemaining: number;
  severity: EdoreczeniaAlertSeverity;
  description: string;
}

export interface EdoreczeniaFilterOptions {
  status?: EdoreczeniaStatus;
  recipient?: string;
  sender?: string;
  caseReference?: string;
}
