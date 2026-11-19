export type EdoreczeniaStatus = 
  | 'AWIZO_OCZEKUJE' 
  | 'ODEBRANE_UPD' 
  | 'FIKCJA_DORECZENIA' 
  | 'RECEIVED' 
  | 'CONFIRMED' 
  | 'PENDING';

export interface EdoreczeniaAttachment {
  name: string;
  size?: number;
  hash?: string;
  contentType?: string;
}

export interface EdoreczeniaMessage {
  id: string;
  messageId: string;
  message_id?: string;
  sender: string;
  recipient: string;
  subject: string;
  caseReference: string;
  case_reference?: string;
  receivedAt: string;          // ISO string - data wpłynięcia awizo na adres ADE
  received_at?: string;
  fictionDeadlineAt: string;   // ISO string = receivedAt + 14 dni (art. 42 ustawy o doręczeniach elektronicznych)
  fiction_deadline_at?: string;
  status: EdoreczeniaStatus;
  updReceived: boolean;        // true tylko po manualnym odebraniu i podpisaniu UPD
  upd_received: boolean;
  updSignedAt?: string;        // ISO string chwili manualnego podpisania UPD
  signedBy?: string;           // Imię i nazwisko / rola osoby, która manualnie podpisała UPD
  confirmedBy?: string;
  proceduralDaysLimit: number; // liczba dni na zaskarżenie / odpowiedź (domyślnie 7 lub 14)
  effectiveDeliveryAt?: string;// ISO string - data formalnego doręczenia (z UPD lub z upływu 14 dni fikcji)
  effective_delivery_at?: string;
  proceduralDeadlineAt?: string;// ISO string - ostateczny termin na czynność procesową
  procedural_deadline_at?: string;
  estimatedProceduralDeadlineAt?: string; // ISO string - prognozowany termin w przypadku fikcji doręczenia
  content?: string;
  attachments?: EdoreczeniaAttachment[];
  metadata?: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

export interface RegisterAwizoRequest {
  messageId?: string;
  message_id?: string;
  sender: string;
  recipient: string;
  subject: string;
  caseReference?: string;
  case_reference?: string;
  receivedAt?: string;
  received_at?: string;
  status?: EdoreczeniaStatus;
  proceduralDaysLimit?: number; // domyślnie 14 lub 7
  content?: string;
  attachments?: EdoreczeniaAttachment[];
  metadata?: Record<string, any>;
}

export interface SignManualUpdRequest {
  signedBy?: string;
  confirmedBy?: string;
  signedAt?: string;
  confirmedAt?: string;
  notes?: string;
  signatureMetadata?: Record<string, any>;
  metadata?: Record<string, any>;
  targetStatus?: EdoreczeniaStatus;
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
