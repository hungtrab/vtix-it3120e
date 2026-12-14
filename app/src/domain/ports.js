'use strict';

/**
 * Explicit Port Contracts matching diagrams/14-design-class-ports.puml & docs/glossary.md.
 * Any language refactor (Go interfaces, Java interfaces, Rust traits, Python Protocols)
 * simply re-implements these 7 interfaces while keeping application services untouched.
 */

function assertPort(adapter, portName, methods) {
  for (const method of methods) {
    if (typeof adapter?.[method] !== 'function') {
      throw new Error(`Adapter for ${portName} is missing required method: ${method}()`);
    }
  }
  return adapter;
}

const PortContracts = Object.freeze({
  QueueStorePort: [
    'joinQueue',
    'heartbeat',
    'shufflePreQueue',
    'admitNextBatch',
    'getStatus',
    'consumeTokenOnce',
  ],
  SeatGridPort: [
    'loadEvent',
    'hydrateSoldTickets',
    'getEventAvailability',
    'atomicHoldSeats',
    'atomicHoldStanding',
    'extendHold',
    'countUserActiveHolds',
    'confirmHold',
    'releaseHold',
    'expireHolds',
    'getClusterHealth',
  ],
  OrderRepositoryPort: [
    'createUser',
    'getUserByEmail',
    'createSession',
    'getSession',
    'deleteSession',
    'saveEvent',
    'getEvent',
    'listEvents',
    'updateEventStatus',
    'rescheduleEvent',
    'getEventRevenueReport',
    'savePromo',
    'tryConsumePromo',
    'countUserActiveTickets',
    'createHeldOrder',
    'getOrder',
    'listUserOrders',
    'hasActivePaymentPending',
    'casOrderTransition',
    'insertPaymentTxnIdempotent',
    'syncCommitPaidAndTickets',
    'findStalePaymentPending',
    'findExpiredHeldOrders',
    'getTicket',
    'listUserTickets',
    'listEventTickets',
    'updateTicket',
    'replaceTicketOnTransferOrResale',
    'createTransfer',
    'getTransfer',
    'updateTransfer',
    'cancelPendingTransfersForEvent',
    'createResaleListing',
    'listActiveResales',
    'updateResaleListing',
    'cancelActiveResalesForEvent',
    'upsertCheckinRecord',
    'listCheckinConflicts',
    'enqueueOutbox',
    'fetchPendingOutbox',
    'markOutboxDispatched',
    'markEventProcessedIdempotent',
    'getStorageStats',
  ],
  PaymentGatewayPort: [
    'getName',
    'createQrPayment',
    'verifyWebhook',
    'queryTransaction',
    'refund',
  ],
  TicketSignerPort: [
    'getPublicKeyPem',
    'signTicket',
    'verifyTicket',
    'signAdmissionToken',
    'verifyAdmissionToken',
    'encryptSnapshot',
    'decryptSnapshot',
  ],
  EmailServicePort: [
    'sendMail',
  ],
  EventBusPort: [
    'subscribe',
    'publish',
    'dispatchPendingOutbox',
  ],
});

module.exports = { assertPort, PortContracts };
