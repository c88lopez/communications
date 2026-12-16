import type { JsonValue, MessageBody } from '../messages/message-body.js';

// What the service tells its client (padel-admin), through the events
// queue. The id is the same for the same fact, so the receiver can drop a
// delivery it has already handled.
export type ServiceEvent =
  | {
      id: string;
      type: 'message.received';
      tenantId: string;
      occurredAt: string;
      data: {
        message: MessageBody;
        // The outbound message a reply answers (a quick reply's template),
        // with its metadata, so the client knows what it's about.
        replyTo: { messageId: string; metadata: JsonValue } | null;
      };
    }
  | {
      id: string;
      type: 'message.status';
      tenantId: string;
      occurredAt: string;
      data: {
        messageId: string;
        status: 'sent' | 'delivered' | 'read' | 'failed';
        error: string | null;
        metadata: JsonValue;
      };
    }
  | {
      id: string;
      type: 'template.status';
      tenantId: string;
      occurredAt: string;
      data: {
        templateId: string;
        status: 'pending' | 'approved' | 'rejected' | 'paused' | 'disabled';
        category: 'marketing' | 'utility';
        rejectionReason: string | null;
      };
    };

// BullMQ refuses ":" in job ids, so the parts are joined with ".".
export function eventId(type: ServiceEvent['type'], ...parts: string[]) {
  return [type, ...parts].join('.');
}
