import { Request, Response } from 'express';
import { AuthenticatedRequest, ApiResponse } from '../types';
import { AuthService } from '../services/authService';
import { asyncHandler } from '../middleware/errorHandler';
import { validate, validateQuery, phoneSchema } from '../middleware/validation';
import Joi from 'joi';
import { clearSessionCookies, maybeSetAuthCookies } from '../middleware/authCookies';
import {
  extractSessionMeta,
  revokeAuthSessionById,
  revokeAllAuthSessions,
  revokeOtherAuthSessions,
  listActiveAuthSessions,
} from '../services/authSessionService';
import { prisma } from '../lib/prisma';

/** Без проверки списка TLD — иначе Joi отклоняет служебные адреса (*.local и т.п.). */
const loginEmail = Joi.string().email({ tlds: { allow: false } }).required();

/** Собирает JSON profileMeta для ADMIN / PROMOTER из полей create/update. */
function buildStaffProfileMetaFromBody(
  role: string,
  body: Record<string, unknown>
): string | null {
  if (body.profileMeta != null) {
    if (typeof body.profileMeta === 'string') {
      return body.profileMeta.trim() || null;
    }
    if (typeof body.profileMeta === 'object') {
      return JSON.stringify(body.profileMeta);
    }
  }

  const meta: Record<string, unknown> = {};
  if (role === 'ADMIN' || !role) {
    if (body.responsibilityZone != null) meta.responsibilityZone = body.responsibilityZone;
    if (body.position != null) meta.position = body.position;
    if (body.experience != null) meta.experience = body.experience;
    if (body.comment != null) meta.comment = body.comment;
    if (Array.isArray(body.permissions)) meta.permissions = body.permissions;
  }
  if (role === 'PROMOTER' || !role) {
    if (body.dateOfBirth != null) meta.dateOfBirth = body.dateOfBirth;
    if (body.workArea != null) meta.workArea = body.workArea;
    if (body.workRadiusKm != null) meta.workRadiusKm = body.workRadiusKm;
    if (body.pricePerShift != null) meta.pricePerShift = body.pricePerShift;
    if (body.pricePerClient != null) meta.pricePerClient = body.pricePerClient;
    if (body.transport != null) meta.transport = body.transport;
    if (body.socialLink != null) meta.socialLink = body.socialLink;
    if (body.notes != null) meta.notes = body.notes;
  }
  if (body.branchId != null && body.branchId !== '') meta.branchId = body.branchId;
  return Object.keys(meta).length ? JSON.stringify(meta) : null;
}

// Validation schemas
const registerSchema = Joi.object({
  tenantName: Joi.string().min(2).max(100).required(),
  email: Joi.string().email().required(),
  password: Joi.string().min(6).required(),
  firstName: Joi.string().min(2).max(50).required(),
  lastName: Joi.string().min(2).max(50).required(),
  phone: phoneSchema,
  refCode: Joi.string().trim().max(64).allow('', null).optional(),
  promoCode: Joi.string().trim().max(64).allow('', null).optional(),
  referralCode: Joi.string().trim().max(64).allow('', null).optional(),
});

const loginSchema = Joi.object({
  email: loginEmail,
  password: Joi.string().required()
});

const marketerLoginSchema = Joi.object({
  email: loginEmail,
  password: Joi.string().required()
});

const promoCodeAdminLoginSchema = Joi.object({
  email: loginEmail,
  password: Joi.string().required()
});

const createUserSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().min(6).required(),
  firstName: Joi.string().min(2).max(50).required(),
  lastName: Joi.string().min(2).max(50).required(),
  middleName: Joi.string().max(50).allow('', null).optional(),
  phone: phoneSchema,
  role: Joi.string().valid('ADMIN', 'TRAINER', 'PROMOTER').required(),
  isActive: Joi.boolean().optional(),
  branchId: Joi.string().allow('', null).optional(),
  permissions: Joi.array().items(Joi.string()).optional(),
  profileMeta: Joi.alternatives().try(Joi.string().allow('', null), Joi.object()).optional(),
  // ADMIN extras (folded into profileMeta in controller)
  responsibilityZone: Joi.string().allow('', null).optional(),
  position: Joi.string().allow('', null).optional(),
  experience: Joi.alternatives().try(Joi.number(), Joi.string().allow('', null)).optional(),
  comment: Joi.string().allow('', null).optional(),
  // PROMOTER extras
  dateOfBirth: Joi.string().allow('', null).optional(),
  workArea: Joi.string().allow('', null).optional(),
  workRadiusKm: Joi.alternatives().try(Joi.number(), Joi.string().allow('', null)).optional(),
  pricePerShift: Joi.alternatives().try(Joi.number(), Joi.string().allow('', null)).optional(),
  pricePerClient: Joi.alternatives().try(Joi.number(), Joi.string().allow('', null)).optional(),
  transport: Joi.string().allow('', null).optional(),
  socialLink: Joi.string().allow('', null).optional(),
  notes: Joi.string().allow('', null).optional(),
}).unknown(true);

const changePasswordSchema = Joi.object({
  currentPassword: Joi.string().required(),
  newPassword: Joi.string().min(6).required()
});

const resetPasswordSchema = Joi.object({
  email: Joi.string().email().required()
});

const newPasswordSchema = Joi.object({
  token: Joi.string().required(),
  newPassword: Joi.string().min(6).required()
});

const updateProfileSchema = Joi.object({
  firstName: Joi.string().min(2).max(50).optional(),
  lastName: Joi.string().min(2).max(50).optional(),
  phone: phoneSchema
});

const changeEmailSchema = Joi.object({
  newEmail: Joi.string().email().required().messages({
    'string.email': 'Некорректный формат адреса электронной почты',
    'any.required': 'Укажите новый адрес электронной почты'
  }),
  password: Joi.string().required().messages({
    'any.required': 'Пароль обязателен для подтверждения'
  })
});

/**
 * Register a new tenant and owner
 */
export const register = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const result = await AuthService.registerTenant(req.body);
  const refCode = (req.body as any)?.refCode || (req.body as any)?.referralCode;
  const promoCode = (req.body as any)?.promoCode;
  if (result?.tenant?.id) {
    if (refCode) {
      try {
        const { applyReferralConversion } = await import('../services/referralConversionService');
        await applyReferralConversion(String(refCode), result.tenant.id);
      } catch (e) {
        console.error('Referral conversion on register failed:', e);
      }
    }
    if (promoCode) {
      try {
        const { applyPromoCodeAttribution } = await import('../services/referralConversionService');
        await applyPromoCodeAttribution(String(promoCode), result.tenant.id);
      } catch (e) {
        console.error('Promo attribution on register failed:', e);
      }
    }
  }
  maybeSetAuthCookies(res, result);
  res.status(201).json({
    success: true,
    data: result,
    message: 'Организация успешно зарегистрирована'
  });
});

/**
 * Login user
 */
export const login = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { email, password } = req.body;
  const result = await AuthService.login(email, password, extractSessionMeta(req));
  maybeSetAuthCookies(res, result);
  res.json({
    success: true,
    data: result,
    message: 'Вход выполнен успешно'
  });
  return;
});

/**
 * Единый вход для всех ролей кроме клиентов (форма /login)
 */
export const unifiedStaffLogin = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { email, password } = req.body;
  const result = await AuthService.unifiedStaffLogin(email, password, extractSessionMeta(req));
  maybeSetAuthCookies(res, result);
  res.json({
    success: true,
    data: result,
    message: 'Вход выполнен успешно',
  });
});

/**
 * Login marketer
 */
export const marketerLogin = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { email, password } = req.body;
  const result = await AuthService.marketerLogin(email, password, extractSessionMeta(req));
  maybeSetAuthCookies(res, result);
  res.json({
    success: true,
    data: result,
    message: 'Вход маркетолога выполнен успешно'
  });
  return;
});

/**
 * Login promo code admin
 */
export const promoCodeAdminLogin = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { email, password } = req.body;
  const result = await AuthService.promoCodeAdminLogin(email, password);
  maybeSetAuthCookies(res, result);
  res.json({
    success: true,
    data: result,
    message: 'Вход администратора промокодов выполнен успешно'
  });
  return;
});

/**
 * Create a new user (admin or trainer)
 */
export const createUser = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (!req.tenantId) {
    res.status(400).json({
      success: false,
      error: 'Требуется организация'
    });
    return;
  }

  if (!req.user) {
    res.status(401).json({
      success: false,
      error: 'Пользователь не аутентифицирован'
    });
    return;
  }

  // ADMIN может создавать тренеров и промоутеров; OWNER — администраторов, тренеров и промоутеров
  let role = req.body.role as string;
  if (req.user.role === 'ADMIN') {
    if (role && role !== 'TRAINER' && role !== 'PROMOTER') {
      res.status(403).json({
        success: false,
        error: 'Администратор может создавать только тренеров и промоутеров'
      });
      return;
    }
    if (!role) role = 'TRAINER';
  } else if (req.user.role === 'OWNER') {
    if (role !== 'ADMIN' && role !== 'TRAINER' && role !== 'PROMOTER') {
      res.status(400).json({
        success: false,
        error: 'Роль должна быть: администратор, тренер или промоутер'
      });
      return;
    }
  } else {
    res.status(403).json({
      success: false,
      error: 'Недостаточно прав для создания пользователей'
    });
    return;
  }

  const body = req.body as Record<string, unknown>;
  const profileMeta = buildStaffProfileMetaFromBody(role, body);
  const userData = {
    email: body.email,
    password: body.password,
    firstName: body.firstName,
    lastName: body.lastName,
    middleName: body.middleName,
    phone: body.phone,
    isActive: body.isActive,
    role,
    tenantId: req.tenantId,
    profileMeta,
  };

  const result = await AuthService.createUser(userData as any);
  
  res.status(201).json({
    success: true,
    data: result,
    message: 'Пользователь успешно создан'
  });
  return;
});

/**
 * Get current user profile
 */
export const getProfile = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: 'Пользователь не аутентифицирован'
    });
    return;
  }

  const profile = await AuthService.getUserProfile(req.user.id);
  
  res.json({
    success: true,
    data: profile
  });
  return;
});

/**
 * Update user profile
 */
export const updateProfile = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: 'Пользователь не аутентифицирован'
    });
    return;
  }

  const result = await AuthService.updateUserProfile(req.user.id, req.body);
  
  res.json({
    success: true,
    data: result,
    message: 'Профиль успешно обновлён'
  });
  return;
});

/**
 * Update user by ID (owner only)
 */
export const updateUserById = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: 'Пользователь не аутентифицирован'
    });
    return;
  }

  // Only owner can update users
  if (req.user.role !== 'OWNER') {
    res.status(403).json({
      success: false,
      error: 'Доступ запрещен. Только владелец может обновлять пользователей'
    });
    return;
  }

  const { id } = req.params;
  const body = { ...(req.body as Record<string, unknown>) };
  delete body.tenantId;
  const roleHint = String(body.role || '');
  const profileMeta = buildStaffProfileMetaFromBody(roleHint, body);
  if (profileMeta) {
    body.profileMeta = profileMeta;
  }
  const result = await AuthService.updateUserById(id, body as any, req.tenantId!);
  
  res.json({
    success: true,
    data: result,
    message: 'Пользователь успешно обновлён'
  });
  return;
});

/**
 * Change user password
 */
export const changePassword = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: 'Пользователь не аутентифицирован'
    });
    return;
  }

  const { currentPassword, newPassword } = req.body;
  const result = await AuthService.changePassword(req.user.id, currentPassword, newPassword);
  
  res.json({
    success: true,
    data: result
  });
  return;
});

/**
 * Change user email
 */
export const changeEmail = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: 'Пользователь не аутентифицирован'
    });
    return;
  }

  const { newEmail, password } = req.body;
  const result = await AuthService.changeEmail(req.user.id, newEmail, password);
  
  res.json({
    success: true,
    data: result,
    message: 'Электронная почта успешно изменена'
  });
  return;
});

/**
 * Request password reset
 */
export const requestPasswordReset = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { email } = req.body;
  const result = await AuthService.requestPasswordReset(email);
  
  res.json({
    success: true,
    data: result
  });
  return;
});

/**
 * Reset password with token
 */
export const resetPassword = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { token, newPassword } = req.body;
  const result = await AuthService.resetPassword(token, newPassword);
  
  res.json({
    success: true,
    data: result
  });
  return;
});

/**
 * Logout user — отзыв текущей AuthSession + clear cookies
 */
export const logout = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (req.user?.id && req.authSessionId) {
    await revokeAuthSessionById('USER', req.user.id, req.authSessionId);
  }
  clearSessionCookies(res);
  res.json({
    success: true,
    message: 'Выход выполнен успешно'
  });
  return;
});

/**
 * Список активных сессий текущего сотрудника школы.
 */
export const getAuthSessions = asyncHandler(
  async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (!req.user?.id) {
      res.status(401).json({ success: false, error: 'Не авторизован' });
      return;
    }
    const sessions = await listActiveAuthSessions('USER', req.user.id);
    res.json({
      success: true,
      data: {
        sessions: sessions.map((s) => ({
          ...s,
          current: s.id === req.authSessionId,
        })),
      },
    });
  }
);

/** Отзыв одной сессии. */
export const revokeAuthSession = asyncHandler(
  async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (!req.user?.id) {
      res.status(401).json({ success: false, error: 'Не авторизован' });
      return;
    }
    const { id } = req.params;
    const ok = await revokeAuthSessionById('USER', req.user.id, id);
    if (!ok) {
      res.status(404).json({ success: false, error: 'Сессия не найдена' });
      return;
    }
    res.json({ success: true, message: 'Сессия завершена' });
  }
);

/** Завершить все другие сессии (текущую оставить). */
export const revokeOtherAuthSessionsHandler = asyncHandler(
  async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (!req.user?.id || !req.authSessionId) {
      res.status(401).json({ success: false, error: 'Не авторизован' });
      return;
    }
    const count = await revokeOtherAuthSessions('USER', req.user.id, req.authSessionId);
    res.json({
      success: true,
      data: { revoked: count },
      message: 'Другие сессии завершены',
    });
  }
);

/**
 * Выйти везде: bump sessionVersion + revoke all (включая текущую).
 * Клиент должен очистить токен и уйти на login.
 */
export const revokeAllAuthSessionsHandler = asyncHandler(
  async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (!req.user?.id) {
      res.status(401).json({ success: false, error: 'Не авторизован' });
      return;
    }
    await prisma.user.update({
      where: { id: req.user.id },
      data: { sessionVersion: { increment: 1 } },
    });
    const count = await revokeAllAuthSessions('USER', req.user.id);
    clearSessionCookies(res);
    res.json({
      success: true,
      data: { revoked: count },
      message: 'Все сессии завершены',
    });
  }
);

/**
 * Delete user by ID (owner only)
 */
export const deleteUser = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: 'Пользователь не аутентифицирован'
    });
    return;
  }

  // Only owner can delete users
  if (req.user.role !== 'OWNER') {
    res.status(403).json({
      success: false,
      error: 'Доступ запрещен. Только владелец может удалять пользователей'
    });
    return;
  }

  const { id } = req.params;
  
  // Нельзя удалить самого себя
  if (id === req.user.id) {
    res.status(400).json({
      success: false,
      error: 'Нельзя удалить самого себя'
    });
    return;
  }

  // Получаем tenantId из пользователя или из запроса
  const tenantId = req.tenantId || req.user.tenantId;
  if (!tenantId) {
    res.status(400).json({
      success: false,
      error: 'Организация не найдена'
    });
    return;
  }

  const result = await AuthService.deleteUser(id, tenantId);
  
  res.json({
    success: true,
    data: result,
    message: 'Пользователь успешно удален'
  });
  return;
});

/**
 * Verify token validity
 */
export const verifyToken = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: 'Неверный токен'
    });
    return;
  }

  res.json({
    success: true,
    data: {
      user: {
        id: req.user.id,
        email: req.user.email,
        firstName: req.user.firstName,
        lastName: req.user.lastName,
        role: req.user.role,
        tenantId: req.user.tenantId
      },
      tenant: req.tenant
    }
  });
  return;
});

// Export validation middleware
export const validateRegister = validate(registerSchema);
export const validateLogin = validate(loginSchema);
export const validateMarketerLogin = validate(marketerLoginSchema);
export const validatePromoCodeAdminLogin = validate(promoCodeAdminLoginSchema);
export const validateCreateUser = validate(createUserSchema);
export const validateChangePassword = validate(changePasswordSchema);
export const validateChangeEmail = validate(changeEmailSchema);
export const validateResetPassword = validate(resetPasswordSchema);
export const validateNewPassword = validate(newPasswordSchema);
export const validateUpdateProfile = validate(updateProfileSchema);
