import type Database from 'better-sqlite3';
import { createUuid } from './db.ts';
import type { UserRole } from '../src/shared/finance.ts';

export interface NotificationInput {
  userId?: string | null;
  targetRole?: UserRole | null;
  category: string;
  title: string;
  message: string;
  channels?: Array<'IN_APP' | 'EMAIL' | 'SMS'>;
  metadata?: Record<string, unknown>;
}

export function dispatchNotification(db: Database.Database, input: NotificationInput): void {
  const now = new Date().toISOString();
  const channels = input.channels && input.channels.length > 0 ? input.channels : ['IN_APP'];
  const stmt = db.prepare(`
    INSERT INTO notifications (id, user_id, target_role, channel, category, title, message, is_read, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `);

  for (const channel of channels) {
    stmt.run(
      createUuid(),
      input.userId ?? null,
      input.targetRole ?? null,
      channel,
      input.category,
      input.title,
      input.message,
      input.metadata ? JSON.stringify(input.metadata) : null,
      now
    );
  }
}

export function writeAuditLog(
  db: Database.Database,
  params: {
    actorUserId: string | null;
    actorRole: string;
    action: string;
    entityType: string;
    entityId: string;
    previousValue?: unknown;
    newValue?: unknown;
    ipAddress?: string;
  }
): void {
  db.prepare(`
    INSERT INTO audit_logs (
      id, actor_user_id, actor_role, action, entity_type, entity_id,
      previous_value_json, new_value_json, ip_address, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    createUuid(),
    params.actorUserId,
    params.actorRole,
    params.action,
    params.entityType,
    params.entityId,
    params.previousValue !== undefined ? JSON.stringify(params.previousValue) : null,
    params.newValue !== undefined ? JSON.stringify(params.newValue) : null,
    params.ipAddress ?? null,
    new Date().toISOString()
  );
}
