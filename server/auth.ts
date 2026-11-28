import type { NextFunction, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import { STAFF_ROLES, type UserRole } from '../src/shared/finance.ts';
import { sha256Hex, verifySessionToken } from './crypto.ts';

export interface AuthenticatedUser {
  id: string;
  email: string;
  phone: string;
  role: UserRole;
  status: string;
  emailVerified: boolean;
  phoneVerified: boolean;
  twoFactorEnabled: boolean;
  sessionId: string;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
    }
  }
}

export function createAuthMiddleware(db: Database.Database) {
  return (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const token = authHeader.slice(7).trim();
    const payload = verifySessionToken(token);
    if (!payload) {
      res.status(401).json({ error: 'Invalid or expired session token' });
      return;
    }

    const tokenHash = sha256Hex(token);
    const session = db
      .prepare(`
        SELECT s.id, s.is_active, s.expires_at, u.id as uid, u.email, u.phone, u.role, u.status,
               u.email_verified, u.phone_verified, u.two_factor_enabled
        FROM user_sessions_devices s
        JOIN users u ON u.id = s.user_id
        WHERE s.id = ? AND s.token_hash = ? AND s.is_active = 1
      `)
      .get(payload.sid, tokenHash) as
      | {
          id: string;
          is_active: number;
          expires_at: string;
          uid: string;
          email: string;
          phone: string;
          role: UserRole;
          status: string;
          email_verified: number;
          phone_verified: number;
          two_factor_enabled: number;
        }
      | undefined;

    if (!session || new Date(session.expires_at).getTime() < Date.now()) {
      res.status(401).json({ error: 'Session revoked or expired' });
      return;
    }

    db.prepare('UPDATE user_sessions_devices SET last_active_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      session.id
    );

    req.authUser = {
      id: session.uid,
      email: session.email,
      phone: session.phone,
      role: session.role,
      status: session.status,
      emailVerified: Boolean(session.email_verified),
      phoneVerified: Boolean(session.phone_verified),
      twoFactorEnabled: Boolean(session.two_factor_enabled),
      sessionId: session.id,
    };

    next();
  };
}

export function requireRoles(allowedRoles: readonly UserRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!allowedRoles.includes(req.authUser.role)) {
      res.status(403).json({
        error: `Access denied. Required role: ${allowedRoles.join(' or ')}`,
      });
      return;
    }
    next();
  };
}

export function requireStaff(req: Request, res: Response, next: NextFunction) {
  return requireRoles(STAFF_ROLES)(req, res, next);
}

// Simple in-memory sliding window rate limiter
export function createRateLimiter(maxRequests: number, windowMs: number) {
  const hits = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.ip || 'unknown'}:${req.path}`;
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxRequests) {
      res.status(429).json({
        error: 'Too many requests. Please wait a moment before trying again.',
      });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
    next();
  };
}
