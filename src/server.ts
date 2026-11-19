import http from 'http';
import { invoiceService } from './services/invoice.service';
import { bookedFileValidator } from './services/booked-file-validator.service';
import { 
  edoreczeniaService, 
  DuplicateAwizoError, 
  AwizoNotFoundError, 
  InvalidUpdStateError 
} from './services/edoreczenia.service';
import { outboxRelay } from './relay/outbox-relay';
import { pool } from './db/pool';
import dotenv from 'dotenv';

dotenv.config();

const PORT = parseInt(process.env.API_PORT || '3001', 10);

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

function sendJson(res: http.ServerResponse, statusCode: number, data: any) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  // Healthcheck endpoint
  if (req.method === 'GET' && url.pathname === '/health') {
    try {
      await pool.query('SELECT 1');
      sendJson(res, 200, {
        status: 'UP',
        timestamp: new Date().toISOString(),
        relay: outboxRelay.getStats()
      });
    } catch (err: any) {
      sendJson(res, 503, {
        status: 'DOWN',
        error: err.message
      });
    }
    return;
  }

  // Outbox stats endpoint
  if (req.method === 'GET' && url.pathname === '/api/outbox/stats') {
    try {
      const stats = await outboxRelay.getOutboxStats();
      sendJson(res, 200, {
        success: true,
        stats,
        relayState: outboxRelay.getStats()
      });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  // Pre-validation endpoint (anti-double booking check)
  if (req.method === 'POST' && url.pathname === '/api/invoices/validate') {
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
      sendJson(res, validation.isValid ? 200 : 409, validation);
    } catch (err: any) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return;
  }

  // Ingest invoice into Transactional Outbox
  if (req.method === 'POST' && url.pathname === '/api/invoices') {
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
          sendJson(res, 409, {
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
      
      sendJson(res, 201, {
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
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  // =========================================================================
  // e-Doręczenia (ADE) Endpoints
  // =========================================================================

  // GET /api/edoreczenia/deadlines — alerty o zbliżających się terminach
  if (req.method === 'GET' && url.pathname === '/api/edoreczenia/deadlines') {
    try {
      const atParam = url.searchParams.get('at');
      const evalDate = atParam ? new Date(atParam) : new Date();
      const deadlines = edoreczeniaService.getDeadlines(evalDate);
      sendJson(res, 200, {
        success: true,
        timestamp: evalDate.toISOString(),
        count: deadlines.length,
        deadlines,
        stats: edoreczeniaService.getStats()
      });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  // GET /api/edoreczenia — lista zarejestrowanych pism ADE z wyliczonymi terminami
  if (req.method === 'GET' && url.pathname === '/api/edoreczenia') {
    try {
      // Automatyczna ewaluacja terminów fikcji na bieżący moment
      edoreczeniaService.evaluateFictionDeadlines(new Date());

      const status = url.searchParams.get('status') as any;
      const recipient = url.searchParams.get('recipient') || undefined;
      const sender = url.searchParams.get('sender') || undefined;
      const caseReference = url.searchParams.get('caseReference') || undefined;

      const messages = edoreczeniaService.getAllMessages({
        status,
        recipient,
        sender,
        caseReference
      });

      sendJson(res, 200, {
        success: true,
        count: messages.length,
        messages,
        stats: edoreczeniaService.getStats()
      });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  // POST /api/edoreczenia/incoming — rejestracja nowego awizo
  if (req.method === 'POST' && url.pathname === '/api/edoreczenia/incoming') {
    try {
      const body = await parseJsonBody(req);
      const message = edoreczeniaService.registerAwizo(body);
      sendJson(res, 201, {
        success: true,
        message
      });
    } catch (err: any) {
      if (err instanceof DuplicateAwizoError) {
        sendJson(res, 409, {
          success: false,
          error: err.message,
          code: 'DUPLICATE_MESSAGE_ID'
        });
      } else if (err.message && err.message.includes('jest wymagane')) {
        sendJson(res, 400, {
          success: false,
          error: err.message
        });
      } else {
        sendJson(res, 500, { success: false, error: err.message });
      }
    }
    return;
  }

  // POST /api/edoreczenia/:id/upd — manualne odebranie i wygenerowanie UPD
  const updMatch = url.pathname.match(/^\/api\/edoreczenia\/([^/]+)\/upd$/);
  if (req.method === 'POST' && updMatch) {
    try {
      const idOrMessageId = decodeURIComponent(updMatch[1]);
      const body = await parseJsonBody(req);

      if (!body.signedBy || !body.signedBy.trim()) {
        sendJson(res, 400, {
          success: false,
          error: 'Wymagane jest wskazanie osoby manualnie podpisującej UPD (signedBy).'
        });
        return;
      }

      const message = edoreczeniaService.signManualUpd(
        idOrMessageId,
        body.signedBy,
        body.signedAt,
        body.metadata
      );

      sendJson(res, 200, {
        success: true,
        message
      });
    } catch (err: any) {
      if (err instanceof AwizoNotFoundError) {
        sendJson(res, 404, { success: false, error: err.message });
      } else if (err instanceof InvalidUpdStateError) {
        sendJson(res, 409, { success: false, error: err.message });
      } else {
        sendJson(res, 500, { success: false, error: err.message });
      }
    }
    return;
  }

  // GET /api/edoreczenia/:id — szczegóły konkretnego pisma ADE
  const getSingleMatch = url.pathname.match(/^\/api\/edoreczenia\/([^/]+)$/);
  if (req.method === 'GET' && getSingleMatch && getSingleMatch[1] !== 'incoming' && getSingleMatch[1] !== 'deadlines') {
    try {
      const idOrMessageId = decodeURIComponent(getSingleMatch[1]);
      const message = edoreczeniaService.getMessageById(idOrMessageId);
      if (!message) {
        sendJson(res, 404, { success: false, error: `Nie znaleziono pisma: ${idOrMessageId}` });
        return;
      }
      sendJson(res, 200, { success: true, message });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  // Not Found
  sendJson(res, 404, { error: 'Not Found' });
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
