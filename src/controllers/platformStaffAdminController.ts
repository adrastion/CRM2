import { prisma } from '../lib/prisma';
import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { ApiResponse } from '../types';
import { asyncHandler } from '../middleware/errorHandler';
import { BCRYPT_ROUNDS } from '../constants/security';

function generateOneTimePassword(): string {
  // 12 chars base64url without ambiguous symbols is overkill; keep readable but random
  return crypto.randomBytes(9).toString('base64url');
}

export const superAdminListPlatformStaffUsers = asyncHandler(async (_req: Request, res: Response<ApiResponse>) => {
  const rows = await prisma.platformStaffUser.findMany({
    where: { role: { in: ['SUPPORT', 'DESIGNER', 'SECURITY'] }, email: { not: { endsWith: '@sa-sandbox.local' } } },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      email: true,
      firstName: true,
      lastName: true,
      role: true,
      isActive: true,
      createdAt: true,
    },
  });
  res.json({ success: true, data: rows });
});

export const superAdminCreatePlatformStaffUser = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const { email, role, firstName, lastName } = req.body as {
    email?: string;
    role?: 'SUPPORT' | 'DESIGNER' | 'SECURITY';
    firstName?: string;
    lastName?: string;
  };

  if (!email || !role || !firstName || !lastName) {
    res.status(400).json({ success: false, error: 'Укажите электронную почту, роль, имя и фамилию' });
    return;
  }

  const normalizedEmail = email.toLowerCase().trim();
  if (!normalizedEmail.includes('@')) {
    res.status(400).json({ success: false, error: 'Некорректный адрес электронной почты' });
    return;
  }
  if (!['SUPPORT', 'DESIGNER', 'SECURITY'].includes(role)) {
    res.status(400).json({ success: false, error: 'Некорректная роль' });
    return;
  }

  const existing = await prisma.platformStaffUser.findUnique({ where: { email: normalizedEmail } });
  if (existing) {
    res.status(409).json({ success: false, error: 'Пользователь с таким адресом электронной почты уже существует' });
    return;
  }

  const oneTimePassword = generateOneTimePassword();
  const hashed = await bcrypt.hash(oneTimePassword, BCRYPT_ROUNDS);

  const created = await prisma.platformStaffUser.create({
    data: {
      email: normalizedEmail,
      password: hashed,
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      role,
      isActive: true,
      mustChangePassword: true,
      passwordChangedAt: null,
    } as any,
  });

  res.status(201).json({
    success: true,
    data: {
      staff: {
        id: created.id,
        email: created.email,
        firstName: created.firstName,
        lastName: created.lastName,
        role: created.role,
      },
      oneTimePassword,
    },
  });
});

