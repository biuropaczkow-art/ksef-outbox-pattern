import { outboxRelay } from './relay/outbox-relay';
import { rabbitMQPublisher } from './messaging/rabbitmq.publisher';
import { idempotencyService } from './services/idempotency.service';
import { closePool } from './db/pool';
import { startServer, stopServer } from './server';

console.log('╔══════════════════════════════════════════════════════════════╗');
console.log('║  KSeF Outbox Relay Worker & Ingest API                       ║');
console.log('╚══════════════════════════════════════════════════════════════╝');

async function main() {
  try {
    const port = parseInt(process.env.API_PORT || '3001', 10);
    await startServer(port);
    await outboxRelay.start();
    
    // Keep process alive
    process.on('SIGINT', async () => {
      console.log('\n🛑 Received SIGINT, shutting down gracefully...');
      await stopServer();
      await outboxRelay.stop();
      await closePool();
      process.exit(0);
    });

    process.on('SIGTERM', async () => {
      console.log('\n🛑 Received SIGTERM, shutting down gracefully...');
      await stopServer();
      await outboxRelay.stop();
      await closePool();
      process.exit(0);
    });

    // Periodic stats logging
    setInterval(() => {
      const stats = outboxRelay.getStats();
      console.log(`📊 Relay Stats: Processed=${stats.eventsProcessed}, Failed=${stats.eventsFailed}, LastRun=${stats.lastRun?.toISOString() || 'never'}`);
    }, 60000);

  } catch (error) {
    console.error('❌ Failed to start worker:', error);
    await closePool();
    process.exit(1);
  }
}

main();
