import { prisma } from '../lib/prisma';
import { Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { AuthenticatedRequest, ApiResponse } from '../types';
import { asyncHandler } from './errorHandler';
import { isSessionVersionValid } from '../utils/sessionVersion';
import { assertAuthSessionActive } from '../services/authSessionService';

/**
 * Доступ к панели платформы: супер-админ или персонал платформы.
 *
 * Разделение прав:
 * — супер-админ (`superAdmin`) — полный доступ, включая изменение тарифов;
 * — персонал платформы (`platformStaff`) — только чтение.
 */
export type PlatformActorType = 'SUPER_ADMIN' | 'PLATFORM_STAFF';

export interface PlatformActor {
  type: PlatformActorType;
  id: string;
  email: string;
  /** Роль персонала платформы: SUPPORT | DESIGNER | SECURITY. */
  role?: string;
  canWrite: boolean;
}

/**
 * Middleware to verify super admin JWT token
 */
export const authenticateSuperAdmin = asyncHandler(async (
  req: AuthenticatedRequest,
  res: Response<ApiResponse>,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    const queryToken =
      typeof req.query.access_token === 'string' ? req.query.access_token.trim() : '';
    // Только скачивание APK: <a href> не шлёт Authorization, axios на больших файлах даёт timeout 10s.
    const allowQueryToken =
      req.method === 'GET' &&
      (req.path === '/mobile-apk/file' || String(req.originalUrl || '').includes('/mobile-apk/file'));

    let token = '';
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
    } else if (allowQueryToken && queryToken) {
      token = queryToken;
    } else {
      res.status(401).json({
        success: false,
        error: 'Требуется токен доступа'
      });
      return;
    }
    
    if (!process.env.JWT_SECRET) {
      res.status(500).json({
        success: false,
        error: 'Ошибка настройки сервера авторизации'
      });
      return;
    }

    // Verify JWT token
    const decoded = jwt.verify(token, process.env.JWT_SECRET) as any;
    
    // Check if it's a super admin token
    if (decoded.type !== 'SUPER_ADMIN') {
      res.status(403).json({
        success: false,
        error: 'Неверный тип токена. Требуется токен супер-администратора.'
      });
      return;
    }
    
    // Get super admin from database
    const superAdmin = await prisma.superAdmin.findUnique({
      where: { id: decoded.userId },
    });

    if (!superAdmin || !superAdmin.isActive || !isSessionVersionValid(decoded, superAdmin.sessionVersion)) {
      res.status(401).json({
        success: false,
        error: 'Недействительный или неактивный супер-администратор'
      });
      return;
    }

    if (!(await assertAuthSessionActive(decoded.jti, 'SUPER_ADMIN', superAdmin.id))) {
      res.status(401).json({
        success: false,
        error: 'Сессия отозвана или истекла'
      });
      return;
    }

    // Attach super admin to request
    (req as any).superAdmin = superAdmin;
    (req as any).platformActor = {
      type: 'SUPER_ADMIN',
      id: superAdmin.id,
      email: superAdmin.email,
      canWrite: true,
    } satisfies PlatformActor;
    req.authSessionId = decoded.jti;

    next();
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) {
      res.status(401).json({
        success: false,
        error: 'Недействительный токен'
      });
      return;
    }
    throw error;
  }
});

/**
 * Пропускает и супер-админа, и персонал платформы.
 *
 * Используется для справочных данных (например, каталога тарифов), которые
 * персоналу нужно видеть, но не менять. Право на запись выставляется в
 * `platformActor.canWrite` и проверяется в `requirePlatformWrite`.
 */
export const authenticatePlatformViewer = asyncHandler(async (
  req: AuthenticatedRequest,
  res: Response<ApiResponse>,
  next: NextFunction
): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ success: false, error: 'Требуется токен доступа' });
    return;
  }

  if (!process.env.JWT_SECRET) {
    res.status(500).json({ success: false, error: 'Ошибка настройки сервера авторизации' });
    return;
  }

  const token = authHeader.substring(7);

  let decoded: any;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    res.status(401).json({ success: false, error: 'Недействительный токен' });
    return;
  }

  if (decoded.type === 'SUPER_ADMIN') {
    const superAdmin = await prisma.superAdmin.findUnique({ where: { id: decoded.userId } });
    if (
      !superAdmin ||
      !superAdmin.isActive ||
      !isSessionVersionValid(decoded, superAdmin.sessionVersion)
    ) {
      res.status(401).json({ success: false, error: 'Недействительный или неактивный супер-администратор' });
      return;
    }
    if (!(await assertAuthSessionActive(decoded.jti, 'SUPER_ADMIN', superAdmin.id))) {
      res.status(401).json({ success: false, error: 'Сессия отозвана или истекла' });
      return;
    }

    (req as any).superAdmin = superAdmin;
    (req as any).platformActor = {
      type: 'SUPER_ADMIN',
      id: superAdmin.id,
      email: superAdmin.email,
      canWrite: true,
    } satisfies PlatformActor;
    req.authSessionId = decoded.jti;
    next();
    return;
  }

  if (decoded.type === 'PLATFORM_STAFF') {
    const staff = await prisma.platformStaffUser.findUnique({ where: { id: decoded.userId } });
    if (!staff || !staff.isActive) {
      res.status(401).json({ success: false, error: 'Недействительный или неактивный аккаунт сотрудника' });
      return;
    }

    (req as any).platformStaff = staff;
    (req as any).platformActor = {
      type: 'PLATFORM_STAFF',
      id: staff.id,
      email: staff.email,
      role: staff.role,
      // Персонал платформы тарифы не редактирует.
      canWrite: false,
    } satisfies PlatformActor;
    next();
    return;
  }

  res.status(403).json({
    success: false,
    error: 'Требуется доступ супер-админа или персонала платформы',
  });
});

/**
 * Разрешает изменение только тому, у кого есть право на запись.
 * Персонал платформы получает 403 с понятным сообщением.
 */
export const requirePlatformWrite = (
  req: AuthenticatedRequest,
  res: Response<ApiResponse>,
  next: NextFunction
): void => {
  const actor = (req as any).platformActor as PlatformActor | undefined;

  if (!actor) {
    res.status(401).json({ success: false, error: 'Не авторизован' });
    return;
  }

  if (!actor.canWrite) {
    res.status(403).json({
      success: false,
      error: 'Изменение тарифов доступно только супер-администратору',
    });
    return;
  }

  next();
};
