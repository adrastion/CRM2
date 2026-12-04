import { Request, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { ApiResponse } from '../types';
import { HttpError } from '../utils/httpError';
import { LogFileService } from '../services/logFileService';
import { PRISMA_FIELD_LABELS } from '../utils/localizeJoi';

/**
 * Global error handler middleware
 */
export const errorHandler = (
  error: Error,
  req: Request,
  res: Response<ApiResponse>,
  next: NextFunction
): void => {
  console.error('Error:', error);

  // Дублируем ошибку в файл логов: панель супер-админа умеет его просматривать,
  // выгружать и очищать. Ожидаемые ошибки авторизации не записываем, чтобы
  // файл не заполнялся шумом.
  if (!(error instanceof HttpError) || error.statusCode >= 500) {
    LogFileService.appendError(
      `${req.method} ${req.originalUrl} — ${error.name}: ${error.message}\n${error.stack || ''}`
    );
  }

  // Ошибки с явным статусом (единая авторизация и т.п.)
  if (error instanceof HttpError) {
    const payload =
      error.details != null
        ? { data: error.details }
        : error.field
          ? { data: [{ field: error.field, message: error.message }] }
          : {};
    res.status(error.statusCode).json({
      success: false,
      error: error.message,
      ...payload,
    });
    return;
  }

  // Prisma errors
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    handlePrismaError(error, res);
    return;
  }

  if (error instanceof Prisma.PrismaClientValidationError) {
    res.status(400).json({
      success: false,
      error: 'Ошибка проверки: переданы некорректные данные'
    });
    return;
  }

  // JWT errors
  if (error.name === 'JsonWebTokenError') {
    res.status(401).json({
      success: false,
      error: 'Недействительный токен'
    });
    return;
  }

  if (error.name === 'TokenExpiredError') {
    res.status(401).json({
      success: false,
      error: 'Срок действия токена истёк'
    });
    return;
  }

  // Validation errors — не отдаём сырой английский текст
  if (error.name === 'ValidationError') {
    const msg = error.message || '';
    const looksRussian = /[А-Яа-яЁё]/.test(msg);
    res.status(400).json({
      success: false,
      error: looksRussian ? msg : 'Ошибка проверки данных',
    });
    return;
  }

  // Multer errors (file upload)
  if (error.name === 'MulterError') {
    handleMulterError(error, res);
    return;
  }

  // Authentication errors — нейтральное сообщение (не раскрываем существование аккаунта)
  if (
    error.message === 'Аккаунт не существует' ||
    error.message === 'Неверный пароль' ||
    error.message === 'Неверный логин или пароль' ||
    error.message.toLowerCase().includes('аккаунт не существует') ||
    error.message.toLowerCase().includes('неверный пароль') ||
    error.message.toLowerCase().includes('неверный логин или пароль') ||
    error.message === 'Неверный логин или пароль' ||
    error.message === 'Account is deactivated' ||
    error.message === 'Tenant account is deactivated' ||
    error.message === 'Аккаунт деактивирован' ||
    error.message === 'Аккаунт организации деактивирован'
  ) {
    const isDeactivated =
      error.message === 'Account is deactivated' ||
      error.message === 'Tenant account is deactivated' ||
      error.message === 'Аккаунт деактивирован' ||
      error.message === 'Аккаунт организации деактивирован';
    res.status(401).json({
      success: false,
      error: isDeactivated ? 'Аккаунт деактивирован' : 'Неверный логин или пароль',
    });
    return;
  }

  // Default error — пользователю всегда понятный русский текст
  res.status(500).json({
    success: false,
    error: 'Внутренняя ошибка сервера',
  });
};

/**
 * Handle Prisma specific errors
 */
const handlePrismaError = (
  error: Prisma.PrismaClientKnownRequestError,
  res: Response<ApiResponse>
): void => {
  switch (error.code) {
    case 'P2002': {
      // Unique constraint violation
      const field = error.meta?.target as string[] | string | undefined;
      const fields = Array.isArray(field) ? field : field ? [field] : [];
      const labels = fields
        .map((f) => PRISMA_FIELD_LABELS[f] || f)
        .filter(Boolean);
      res.status(409).json({
        success: false,
        error: labels.length
          ? `Запись с таким значением («${labels.join('», «')}») уже существует`
          : 'Запись с такими данными уже существует',
      });
      break;
    }

    case 'P2025':
      // Record not found
      res.status(404).json({
        success: false,
        error: 'Запись не найдена'
      });
      break;

    case 'P2003':
      // Foreign key constraint violation
      res.status(400).json({
        success: false,
        error: 'Связанная запись не существует'
      });
      break;

    case 'P2014':
      // Required relation violation
      res.status(400).json({
        success: false,
        error: 'Отсутствует обязательная связь'
      });
      break;

    default:
      res.status(500).json({
        success: false,
        error: 'Ошибка операции с базой данных'
      });
  }
};

/**
 * Handle Multer file upload errors
 */
const handleMulterError = (
  error: any,
  res: Response<ApiResponse>
): void => {
  switch (error.code) {
    case 'LIMIT_FILE_SIZE':
      res.status(400).json({
        success: false,
        error: 'Файл слишком большой'
      });
      break;

    case 'LIMIT_FILE_COUNT':
      res.status(400).json({
        success: false,
        error: 'Загружено слишком много файлов'
      });
      break;

    case 'LIMIT_UNEXPECTED_FILE':
      res.status(400).json({
        success: false,
        error: 'Неожиданное поле файла'
      });
      break;

    default:
      res.status(400).json({
        success: false,
        error: 'Ошибка загрузки файла'
      });
  }
};

/**
 * Async error wrapper
 */
export const asyncHandler = (fn: Function) => {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
};
