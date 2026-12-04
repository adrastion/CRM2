import { Request, Response } from 'express';
import Joi from 'joi';
import { ApiResponse } from '../types';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validation';
import { UnifiedAuthService, AccountType } from '../services/unifiedAuthService';
import { maybeSetAuthCookies } from '../middleware/authCookies';
import { extractSessionMeta } from '../services/authSessionService';

const ACCOUNT_TYPES: AccountType[] = [
  'TENANT_USER',
  'CLIENT',
  'PARENT',
  'MARKETER',
  'PROMO_CODE_ADMIN',
  'SUPER_ADMIN',
  'TESTER',
  'PLATFORM_STAFF',
];

const identifySchema = Joi.object({
  identifier: Joi.string().trim().min(3).max(255).required().messages({
    'string.empty': 'Введите номер телефона или электронную почту',
    'any.required': 'Введите номер телефона или электронную почту',
  }),
});

const loginSchema = Joi.object({
  identifier: Joi.string().trim().min(3).max(255).required().messages({
    'string.empty': 'Введите номер телефона или электронную почту',
    'any.required': 'Введите номер телефона или электронную почту',
  }),
  password: Joi.string().min(1).required().messages({
    'string.empty': 'Введите пароль',
    'any.required': 'Введите пароль',
  }),
  rememberMe: Joi.boolean().default(false),
});

const setupPasswordSchema = Joi.object({
  identifier: Joi.string().trim().min(3).max(255).required(),
  password: Joi.string().min(6).required().messages({
    'string.min': 'Пароль должен содержать минимум 6 символов',
    'any.required': 'Придумайте пароль',
  }),
  confirmPassword: Joi.string().valid(Joi.ref('password')).required().messages({
    'any.only': 'Пароли не совпадают',
    'any.required': 'Подтвердите пароль',
  }),
  acceptTerms: Joi.boolean().valid(true).required().messages({
    'any.only': 'Необходимо принять условия соглашения',
    'any.required': 'Необходимо принять условия соглашения',
  }),
  acceptPrivacy: Joi.boolean().valid(true).required().messages({
    'any.only': 'Необходимо согласие на обработку персональных данных',
    'any.required': 'Необходимо согласие на обработку персональных данных',
  }),
  rememberMe: Joi.boolean().default(false),
  accountType: Joi.string().valid('CLIENT', 'PARENT').optional(),
  accountId: Joi.string().optional(),
});

const selectAccountSchema = Joi.object({
  selectionToken: Joi.string().required(),
  accountType: Joi.string()
    .valid(...ACCOUNT_TYPES)
    .required(),
  accountId: Joi.string().required(),
});

/**
 * Шаг 1 единой авторизации: проверяем телефон/email и решаем,
 * куда вести пользователя — на создание пароля или на ввод пароля.
 */
export const identify = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const result = await UnifiedAuthService.identify(req.body.identifier);
  res.json({ success: true, data: result });
});

/**
 * Шаг 2а: первый вход — пользователь придумывает пароль.
 */
export const setupPassword = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { identifier, password, rememberMe, accountType, accountId } = req.body;
  const result = await UnifiedAuthService.setupPassword(
    identifier,
    password,
    rememberMe,
    extractSessionMeta(req),
    accountType && accountId ? { accountType, accountId } : null
  );
  if ('requiresEmail2fa' in result && result.requiresEmail2fa) {
    res.json({ success: true, data: result });
    return;
  }
  maybeSetAuthCookies(res, result);
  res.json({ success: true, data: result, message: 'Пароль создан' });
});

/**
 * Шаг 2б: обычный вход по паролю.
 */
export const login = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { identifier, password, rememberMe } = req.body;
  const result = await UnifiedAuthService.login(
    identifier,
    password,
    rememberMe,
    extractSessionMeta(req)
  );
  if ('requiresEmail2fa' in result && result.requiresEmail2fa) {
    res.json({ success: true, data: result });
    return;
  }
  maybeSetAuthCookies(res, result);
  res.json({ success: true, data: result });
});

/**
 * Шаг 3: пользователь выбрал организацию/роль.
 */
export const selectAccount = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { selectionToken, accountType, accountId } = req.body;
  const result = await UnifiedAuthService.selectAccount(
    selectionToken,
    accountType,
    accountId,
    extractSessionMeta(req)
  );
  maybeSetAuthCookies(res, result);
  res.json({ success: true, data: result });
});

/**
 * Актуальные linked-сессии SA/Tester для текущего школьного пользователя.
 */
export const getLinkedSessions = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const userId = (req as any).user?.id as string | undefined;
  if (!userId) {
    res.status(401).json({ success: false, error: 'Не авторизован' });
    return;
  }
  const result = await UnifiedAuthService.getLinkedSessionsForUser(
    userId,
    extractSessionMeta(req)
  );
  res.json({ success: true, data: result });
});

export const validateIdentify = validate(identifySchema);
export const validateUnifiedLogin = validate(loginSchema);
export const validateSetupPassword = validate(setupPasswordSchema);
export const validateSelectAccount = validate(selectAccountSchema);
