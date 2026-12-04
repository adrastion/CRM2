import path from 'path';
import dotenv from 'dotenv';
import { PrismaClient, Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';

// Prisma CLI не подгружает .env автоматически для ts-node seed
const rootEnv = path.resolve(__dirname, '..', '.env');
dotenv.config({ path: rootEnv });
dotenv.config();

if (!process.env.DATABASE_URL) {
  console.error(
    '\n❌ DATABASE_URL не задан. Создайте файл `.env` в корне проекта (рядом с package.json).\n' +
      '   PowerShell:  Copy-Item env.example .env\n' +
      '   Укажите строку подключения, например:\n' +
      '   DATABASE_URL="postgresql://USER:PASSWORD@localhost:5432/martial_arts_crm?schema=public"\n'
  );
  process.exit(1);
}

const prisma = new PrismaClient();

const DEMO_PASSWORD = 'password123';
const TENANT_SUBDOMAIN = 'dragon-academy';

async function main() {
  console.log('🌱 Starting database seeding...');
  const hashedPassword = await bcrypt.hash(DEMO_PASSWORD, 12);

  // ---------------------------------------------------------------------------
  // Каталог тарифов платформы (если миграции ещё не вставили строки)
  // ---------------------------------------------------------------------------
  const planSeeds: Array<{
    code: string;
    name: string;
    description: string;
    price: number | null;
    maxTrainers: number | null;
    maxClients: number | null;
    maxGroups: number | null;
    maxBranches: number | null;
    maxTrainings: number | null;
    maxExtraStaff: number | null;
    sortOrder: number;
    supportLevel: string;
  }> = [
    {
      code: 'FREE',
      name: 'Бесплатный',
      description: 'Для начинающих школ и тестирования системы',
      price: 0,
      maxTrainers: 1,
      maxClients: 30,
      maxGroups: 3,
      maxBranches: 1,
      maxTrainings: 10,
      maxExtraStaff: 1,
      sortOrder: 0,
      supportLevel: 'Email (48 часов)',
    },
    {
      code: 'STARTER',
      name: 'Стартовый',
      description: 'Для небольших школ, 1-2 филиала',
      price: 990,
      maxTrainers: 3,
      maxClients: 90,
      maxGroups: 9,
      maxBranches: 2,
      maxTrainings: null,
      maxExtraStaff: 2,
      sortOrder: 1,
      supportLevel: 'Email (24 часа)',
    },
    {
      code: 'BUSINESS',
      name: 'Бизнес',
      description: 'Для средних школ, сеть филиалов',
      price: 2490,
      maxTrainers: 10,
      maxClients: 600,
      maxGroups: 30,
      maxBranches: 5,
      maxTrainings: null,
      maxExtraStaff: 5,
      sortOrder: 2,
      supportLevel: 'Email + Telegram (12 часов)',
    },
    {
      code: 'PROFESSIONAL',
      name: 'Профессиональный',
      description: 'Для крупных школ и сетей',
      price: 4990,
      maxTrainers: 25,
      maxClients: 1500,
      maxGroups: 50,
      maxBranches: 10,
      maxTrainings: null,
      maxExtraStaff: 15,
      sortOrder: 3,
      supportLevel: 'Приоритетная поддержка',
    },
    {
      code: 'ENTERPRISE',
      name: 'Корпоративный',
      description: 'Индивидуальные условия для сетей',
      price: null,
      maxTrainers: null,
      maxClients: null,
      maxGroups: null,
      maxBranches: null,
      maxTrainings: null,
      maxExtraStaff: null,
      sortOrder: 4,
      supportLevel: 'Персональный менеджер',
    },
  ];

  for (const plan of planSeeds) {
    await prisma.subscriptionPlan.upsert({
      where: { code: plan.code },
      create: { ...plan, isPublic: true, isActive: true },
      update: {},
    });
  }
  console.log('✅ Subscription plans ready');

  // ---------------------------------------------------------------------------
  // Супер-админ для локальной разработки
  // ---------------------------------------------------------------------------
  let superAdmin = await prisma.superAdmin.findUnique({
    where: { email: 'admin@platform.com' },
  });
  if (!superAdmin) {
    superAdmin = await prisma.superAdmin.create({
      data: {
        email: 'admin@platform.com',
        password: hashedPassword,
        firstName: 'Admin',
        lastName: 'Super',
        isActive: true,
      },
    });
    console.log('✅ Created super admin:', superAdmin.email);
  } else {
    console.log('✅ Super admin already exists:', superAdmin.email);
  }

  // ---------------------------------------------------------------------------
  // Тенант демо-школы
  // ---------------------------------------------------------------------------
  let tenant = await prisma.tenant.findFirst({
    where: {
      OR: [{ subdomain: TENANT_SUBDOMAIN }, { email: 'admin@dragonacademy.com' }],
    },
  });

  if (!tenant) {
    tenant = await prisma.tenant.create({
      data: {
        name: 'Спортивная школа Dragon Academy',
        subdomain: TENANT_SUBDOMAIN,
        email: 'admin@dragonacademy.com',
        phone: '+7-900-000-0123',
        address: 'ул. Спортивная, 1, Москва',
        settings: JSON.stringify({
          timezone: 'Europe/Moscow',
          currency: 'RUB',
          dateFormat: 'DD.MM.YYYY',
        }),
      },
    });
    console.log('✅ Created tenant:', tenant.name);
  } else {
    console.log('✅ Using existing tenant:', tenant.name);
  }

  await prisma.tenantSettings.upsert({
    where: { tenantId: tenant.id },
    create: {
      tenantId: tenant.id,
      defaultTrainingDuration: 60,
      hasCompletedOnboarding: true,
      onboardingDeclined: false,
      salaryPayoutDay: 25,
      clientCanViewAllTrainers: false,
      clientCanViewAllBranches: false,
    },
    update: {
      hasCompletedOnboarding: true,
    },
  });
  console.log('✅ Tenant settings ready');

  await prisma.subscription.upsert({
    where: { tenantId: tenant.id },
    create: {
      tenantId: tenant.id,
      planType: 'BUSINESS',
      status: 'active',
      startDate: new Date(),
      endDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      autoRenew: true,
      isGranted: true,
      grantedAt: new Date(),
      grantedBy: superAdmin.id,
    },
    update: {
      status: 'active',
      planType: 'BUSINESS',
    },
  });
  console.log('✅ Tenant subscription ready (BUSINESS)');

  // ---------------------------------------------------------------------------
  // Сотрудники школы
  // ---------------------------------------------------------------------------
  async function ensureUser(data: {
    email: string;
    firstName: string;
    lastName: string;
    phone: string;
    role: string;
  }) {
    let user = await prisma.user.findFirst({
      where: { email: data.email, tenantId: tenant!.id },
    });
    if (!user) {
      user = await prisma.user.create({
        data: {
          ...data,
          password: hashedPassword,
          tenantId: tenant!.id,
          emailVerified: true,
          hasCompletedOnboarding: true,
        },
      });
      console.log(`✅ Created ${data.role}:`, user.email);
    } else {
      console.log(`✅ ${data.role} already exists:`, user.email);
    }
    return user;
  }

  const owner = await ensureUser({
    email: 'owner@dragonacademy.com',
    firstName: 'Алексей',
    lastName: 'Владельцев',
    phone: '+7-900-000-0001',
    role: 'OWNER',
  });

  const admin = await ensureUser({
    email: 'admin@dragonacademy.com',
    firstName: 'Мария',
    lastName: 'Админова',
    phone: '+7-900-000-0002',
    role: 'ADMIN',
  });

  const trainer1User = await ensureUser({
    email: 'trainer1@dragonacademy.com',
    firstName: 'Игорь',
    lastName: 'Тренеров',
    phone: '+7-900-000-0003',
    role: 'TRAINER',
  });

  const trainer2User = await ensureUser({
    email: 'trainer2@dragonacademy.com',
    firstName: 'Елена',
    lastName: 'Спаррингова',
    phone: '+7-900-000-0004',
    role: 'TRAINER',
  });

  async function ensureTrainer(userId: string, data: {
    qualification: string;
    experience: number;
    specialization: string;
    salaryType: string;
    salaryAmount: number;
    salaryScheme: string;
    salaryRate: number;
  }) {
    let trainer = await prisma.trainer.findFirst({
      where: { userId, tenantId: tenant!.id },
    });
    if (!trainer) {
      trainer = await prisma.trainer.create({
        data: {
          userId,
          ...data,
          tenantId: tenant!.id,
          hireDate: new Date('2022-01-15'),
        },
      });
      console.log('✅ Created trainer profile for', userId);
    } else {
      console.log('✅ Trainer profile already exists');
    }
    return trainer;
  }

  const trainerProfile1 = await ensureTrainer(trainer1User.id, {
    qualification: '5 дан, сертифицированный инструктор',
    experience: 15,
    specialization: 'Карате, самооборона',
    salaryType: 'fixed',
    salaryAmount: 3500,
    salaryScheme: 'fixed_monthly',
    salaryRate: 3500,
  });

  const trainerProfile2 = await ensureTrainer(trainer2User.id, {
    qualification: '3 дан, специалист по детским группам',
    experience: 8,
    specialization: 'Тхэквондо, детские программы',
    salaryType: 'percentage',
    salaryAmount: 30,
    salaryScheme: 'percent_month',
    salaryRate: 30,
  });

  // ---------------------------------------------------------------------------
  // Филиалы и залы
  // ---------------------------------------------------------------------------
  async function ensureBranch(data: {
    name: string;
    address: string;
    phone: string;
    email: string;
    description: string;
  }) {
    let branch = await prisma.branch.findFirst({
      where: { name: data.name, tenantId: tenant!.id },
    });
    if (!branch) {
      branch = await prisma.branch.create({
        data: { ...data, tenantId: tenant!.id },
      });
    }
    return branch;
  }

  const branch1 = await ensureBranch({
    name: 'Main Dojo',
    address: 'ул. Спортивная, 1, Москва',
    phone: '+7-900-000-0100',
    email: 'main@dragonacademy.com',
    description: 'Основной зал с полным оборудованием',
  });

  const branch2 = await ensureBranch({
    name: 'Westside Branch',
    address: 'ул. Западная, 15, Москва',
    phone: '+7-900-000-0101',
    email: 'west@dragonacademy.com',
    description: 'Филиал для специализированных занятий',
  });
  console.log('✅ Branches ready');

  for (const [trainerId, branchId] of [
    [trainerProfile1.id, branch1.id],
    [trainerProfile1.id, branch2.id],
    [trainerProfile2.id, branch1.id],
  ] as const) {
    await prisma.trainerBranch.upsert({
      where: { trainerId_branchId: { trainerId, branchId } },
      create: { trainerId, branchId },
      update: {},
    });
  }

  async function ensureHall(name: string, branchId: string, capacity: number) {
    let hall = await prisma.hall.findFirst({
      where: { name, branchId, tenantId: tenant!.id },
    });
    if (!hall) {
      hall = await prisma.hall.create({
        data: {
          name,
          description: `Зал «${name}»`,
          capacity,
          branchId,
          tenantId: tenant!.id,
        },
      });
    }
    return hall;
  }

  const hall1 = await ensureHall('Большой зал', branch1.id, 40);
  const hall2 = await ensureHall('Малый зал', branch1.id, 20);
  await ensureHall('Зал филиала', branch2.id, 25);
  console.log('✅ Halls ready');

  // ---------------------------------------------------------------------------
  // Группы
  // ---------------------------------------------------------------------------
  async function ensureGroup(data: {
    name: string;
    description: string;
    maxMembers: number;
    ageMin: number;
    ageMax: number;
    branchId: string;
    trainerId: string;
  }) {
    let group = await prisma.group.findFirst({
      where: { name: data.name, tenantId: tenant!.id },
    });
    if (!group) {
      group = await prisma.group.create({
        data: { ...data, tenantId: tenant!.id },
      });
    }
    return group;
  }

  const group1 = await ensureGroup({
    name: 'Adult Karate - Beginners',
    description: 'Карате для взрослых начинающих',
    maxMembers: 20,
    ageMin: 18,
    ageMax: 65,
    branchId: branch1.id,
    trainerId: trainerProfile1.id,
  });

  const group2 = await ensureGroup({
    name: 'Youth Taekwondo - Intermediate',
    description: 'Тхэквондо для подростков 8–16 лет',
    maxMembers: 15,
    ageMin: 8,
    ageMax: 16,
    branchId: branch1.id,
    trainerId: trainerProfile2.id,
  });

  const group3 = await ensureGroup({
    name: 'Advanced Karate',
    description: 'Продвинутое карате и спарринг',
    maxMembers: 12,
    ageMin: 16,
    ageMax: 50,
    branchId: branch2.id,
    trainerId: trainerProfile1.id,
  });
  console.log('✅ Groups ready');

  // ---------------------------------------------------------------------------
  // Клиенты (+ ЛК), родители, членство в группах
  // ---------------------------------------------------------------------------
  const clientSeeds = [
    {
      firstName: 'Иван',
      lastName: 'Смирнов',
      email: 'john.smith@email.com',
      phone: '+7-900-100-1001',
      dateOfBirth: new Date('1990-05-15'),
      gender: 'male',
      address: 'ул. Дубовая, 10',
      emergencyContact: 'Анна Смирнова',
      emergencyPhone: '+7-900-100-1002',
      medicalNotes: 'Аллергий нет',
      discipline: 'Карате',
      athleteStatus: 'active',
    },
    {
      firstName: 'Емилия',
      lastName: 'Давыдова',
      email: 'emily.davis@email.com',
      phone: '+7-900-100-1003',
      dateOfBirth: new Date('2010-08-22'),
      gender: 'female',
      address: 'ул. Сосновая, 5',
      emergencyContact: 'Роман Давыдов',
      emergencyPhone: '+7-900-100-1004',
      medicalNotes: 'Астма — ингалятор с собой',
      discipline: 'Тхэквондо',
      athleteStatus: 'active',
      schoolOrKindergarten: 'Школа №12',
    },
    {
      firstName: 'Дмитрий',
      lastName: 'Волков',
      email: 'david.wilson@email.com',
      phone: '+7-900-100-1005',
      dateOfBirth: new Date('1985-12-03'),
      gender: 'male',
      address: 'ул. Кленовая, 7',
      emergencyContact: 'Мария Волкова',
      emergencyPhone: '+7-900-100-1006',
      medicalNotes: 'Старая травма колена — щадящий режим',
      discipline: 'Карате',
      athleteStatus: 'active',
    },
    {
      firstName: 'София',
      lastName: 'Коричнева',
      email: 'sophia.brown@email.com',
      phone: '+7-900-100-1007',
      dateOfBirth: new Date('2012-03-18'),
      gender: 'female',
      address: 'ул. Кедровая, 3',
      emergencyContact: 'Михаил Коричнев',
      emergencyPhone: '+7-900-100-1008',
      medicalNotes: 'Нет',
      discipline: 'Тхэквондо',
      athleteStatus: 'active',
      schoolOrKindergarten: 'Гимназия №5',
    },
  ];

  const createdClients = [];
  for (const clientData of clientSeeds) {
    let client = await prisma.client.findFirst({
      where: {
        tenantId: tenant.id,
        email: clientData.email,
      },
    });
    if (!client) {
      client = await prisma.client.create({
        data: {
          ...clientData,
          tenantId: tenant.id,
          password: hashedPassword,
          emailVerified: true,
          isAccountApproved: true,
          accountApprovedAt: new Date(),
          accountApprovedBy: owner.id,
          createdByUserId: admin.id,
          membershipFeePaid: true,
          membershipFeePaidAt: new Date(),
        },
      });
      console.log('✅ Created client:', client.email);
    } else {
      // Обновляем доступ в ЛК, если клиент уже был из старого сида
      client = await prisma.client.update({
        where: { id: client.id },
        data: {
          password: client.password || hashedPassword,
          emailVerified: true,
          isAccountApproved: true,
          accountApprovedAt: client.accountApprovedAt || new Date(),
        },
      });
      console.log('✅ Client already exists:', client.email);
    }
    createdClients.push(client);
  }

  // Родители для детских клиентов (индекс 1 и 3)
  const parentSeeds = [
    {
      clientIndex: 1,
      fullName: 'Роман Давыдов',
      phone: '+7-900-100-1004',
      email: 'parent.davis@email.com',
      relationType: 'father',
      isPrimaryContact: true,
    },
    {
      clientIndex: 3,
      fullName: 'Михаил Коричнев',
      phone: '+7-900-100-1008',
      email: 'parent.brown@email.com',
      relationType: 'father',
      isPrimaryContact: true,
    },
  ];

  for (const p of parentSeeds) {
    const client = createdClients[p.clientIndex];
    let parent = await prisma.parent.findFirst({
      where: { clientId: client.id, email: p.email },
    });
    if (!parent) {
      parent = await prisma.parent.create({
        data: {
          fullName: p.fullName,
          phone: p.phone,
          email: p.email,
          relationType: p.relationType,
          isPrimaryContact: p.isPrimaryContact,
          clientId: client.id,
          tenantId: tenant.id,
          isApproved: true,
          approvedAt: new Date(),
          password: hashedPassword,
          emailVerified: true,
          isAccountApproved: true,
          accountApprovedAt: new Date(),
          accountApprovedBy: owner.id,
        },
      });
      console.log('✅ Created parent:', parent.email);
    } else {
      console.log('✅ Parent already exists:', parent.email);
    }
  }

  const groupAssignments: Array<{ clientIndex: number; groupId: string }> = [
    { clientIndex: 0, groupId: group1.id },
    { clientIndex: 1, groupId: group2.id },
    { clientIndex: 2, groupId: group1.id },
    { clientIndex: 3, groupId: group2.id },
  ];

  for (const a of groupAssignments) {
    await prisma.groupMembership.upsert({
      where: {
        clientId_groupId: {
          clientId: createdClients[a.clientIndex].id,
          groupId: a.groupId,
        },
      },
      create: {
        clientId: createdClients[a.clientIndex].id,
        groupId: a.groupId,
        isActive: true,
      },
      update: { isActive: true },
    });
  }
  console.log('✅ Group memberships ready');

  // ---------------------------------------------------------------------------
  // Абонементы
  // ---------------------------------------------------------------------------
  async function ensureMembership(data: {
    name: string;
    description: string;
    price: number;
    duration: number | null;
    type: string;
    category: string;
    visits?: number | null;
    periodType?: string | null;
    periodMonths?: number | null;
    paymentWindowStartDay?: number | null;
    paymentWindowEndDay?: number | null;
  }) {
    let membership = await prisma.membership.findFirst({
      where: { name: data.name, tenantId: tenant!.id },
    });
    if (!membership) {
      membership = await prisma.membership.create({
        data: {
          name: data.name,
          description: data.description,
          price: data.price,
          duration: data.duration,
          type: data.type,
          category: data.category,
          visits: data.visits ?? null,
          periodType: data.periodType ?? null,
          periodMonths: data.periodMonths ?? null,
          paymentWindowStartDay: data.paymentWindowStartDay ?? null,
          paymentWindowEndDay: data.paymentWindowEndDay ?? null,
          tenantId: tenant!.id,
        },
      });
    }
    return membership;
  }

  const monthlyMembership = await ensureMembership({
    name: 'Monthly Unlimited',
    description: 'Безлимитный доступ ко всем занятиям на месяц',
    price: 89.99,
    duration: 30,
    type: 'monthly',
    category: 'CLIENT',
    periodType: 'FIXED_DAYS',
  });

  const quarterlyMembership = await ensureMembership({
    name: 'Quarterly Package',
    description: '3 месяца безлимитного доступа',
    price: 249.99,
    duration: 90,
    type: 'quarterly',
    category: 'CLIENT',
    periodType: 'FIXED_DAYS',
  });

  await ensureMembership({
    name: 'Annual Membership',
    description: 'Год безлимита (2 месяца в подарок)',
    price: 899.99,
    duration: 365,
    type: 'yearly',
    category: 'CLIENT',
    periodType: 'FIXED_DAYS',
  });

  const visitsMembership = await ensureMembership({
    name: '8 занятий',
    description: 'Пакет на 8 посещений',
    price: 59.99,
    duration: 60,
    type: 'visits',
    category: 'CLIENT',
    visits: 8,
    periodType: 'VISITS',
  });

  const groupMonthly = await ensureMembership({
    name: 'Групповой месячный — Adult Karate',
    description: 'Ежемесячный абонемент группы Adult Karate',
    price: 4500,
    duration: 30,
    type: 'group_monthly',
    category: 'GROUP',
    periodType: 'CALENDAR_PERIOD',
    periodMonths: 1,
    paymentWindowStartDay: 1,
    paymentWindowEndDay: 6,
  });

  await prisma.membershipGroup.upsert({
    where: { groupId: group1.id },
    create: {
      membershipId: groupMonthly.id,
      groupId: group1.id,
      effectiveFrom: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
    },
    update: { membershipId: groupMonthly.id },
  });
  console.log('✅ Membership types ready');

  // Активные клиентские абонементы
  const clientMembershipSeeds = [
    {
      clientIndex: 0,
      membershipId: monthlyMembership.id,
      visitsTotal: null as number | null,
      endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
    {
      clientIndex: 1,
      membershipId: quarterlyMembership.id,
      visitsTotal: null,
      endDate: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
    },
    {
      clientIndex: 2,
      membershipId: visitsMembership.id,
      visitsTotal: 8,
      endDate: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
    },
  ];

  for (const cm of clientMembershipSeeds) {
    const existing = await prisma.clientMembership.findFirst({
      where: {
        clientId: createdClients[cm.clientIndex].id,
        membershipId: cm.membershipId,
        tenantId: tenant.id,
        isActive: true,
      },
    });
    if (!existing) {
      await prisma.clientMembership.create({
        data: {
          clientId: createdClients[cm.clientIndex].id,
          membershipId: cm.membershipId,
          startDate: new Date(),
          endDate: cm.endDate,
          visitsTotal: cm.visitsTotal,
          visitsUsed: cm.visitsTotal ? 2 : 0,
          isActive: true,
          tenantId: tenant.id,
        },
      });
    }
  }
  console.log('✅ Client memberships ready');

  // ---------------------------------------------------------------------------
  // Платежи + finance operations
  // ---------------------------------------------------------------------------
  const paymentSeeds = [
    {
      key: 'seed-pay-monthly-0',
      amount: 89.99,
      type: 'membership',
      status: 'paid',
      paymentMethod: 'card',
      clientIndex: 0,
      membershipId: monthlyMembership.id,
      groupId: group1.id,
      branchId: branch1.id,
    },
    {
      key: 'seed-pay-quarterly-1',
      amount: 249.99,
      type: 'membership',
      status: 'paid',
      paymentMethod: 'transfer',
      clientIndex: 1,
      membershipId: quarterlyMembership.id,
      groupId: group2.id,
      branchId: branch1.id,
    },
    {
      key: 'seed-pay-single-2',
      amount: 25.0,
      type: 'single',
      status: 'paid',
      paymentMethod: 'cash',
      notes: 'Разовое занятие',
      clientIndex: 2,
      membershipId: null as string | null,
      groupId: group1.id,
      branchId: branch1.id,
    },
  ];

  for (const p of paymentSeeds) {
    const existingFin = await prisma.financeOperation.findFirst({
      where: { tenantId: tenant.id, externalKey: p.key },
    });
    if (existingFin) continue;

    const payment = await prisma.payment.create({
      data: {
        amount: p.amount,
        type: p.type,
        status: p.status,
        paymentMethod: p.paymentMethod,
        notes: p.notes,
        clientId: createdClients[p.clientIndex].id,
        membershipId: p.membershipId,
        groupId: p.groupId,
        branchId: p.branchId,
        paidAt: new Date(),
        tenantId: tenant.id,
      },
    });

    await prisma.financeOperation.create({
      data: {
        tenantId: tenant.id,
        direction: 'income',
        typeCode: p.type === 'membership' ? 'membership' : 'client_payment',
        title:
          p.type === 'membership'
            ? `Оплата абонемента — ${createdClients[p.clientIndex].lastName}`
            : `Оплата занятия — ${createdClients[p.clientIndex].lastName}`,
        amount: p.amount,
        occurredAt: new Date(),
        clientId: createdClients[p.clientIndex].id,
        groupId: p.groupId,
        branchId: p.branchId,
        paymentId: payment.id,
        externalKey: p.key,
        createdById: admin.id,
      },
    });
  }

  // Пример расхода
  const rentKey = 'seed-expense-rent';
  const existingRent = await prisma.financeOperation.findFirst({
    where: { tenantId: tenant.id, externalKey: rentKey },
  });
  if (!existingRent) {
    await prisma.financeOperation.create({
      data: {
        tenantId: tenant.id,
        direction: 'expense',
        typeCode: 'rent',
        title: 'Аренда зала Main Dojo',
        amount: 80000,
        occurredAt: new Date(),
        branchId: branch1.id,
        externalKey: rentKey,
        createdById: owner.id,
        notes: 'Демо-расход за текущий месяц',
      },
    });
  }
  console.log('✅ Payments & finance operations ready');

  // ---------------------------------------------------------------------------
  // Способ оплаты школы
  // ---------------------------------------------------------------------------
  let paymentMethod = await prisma.schoolPaymentMethod.findFirst({
    where: { tenantId: tenant.id, title: 'СБП / перевод' },
  });
  if (!paymentMethod) {
    paymentMethod = await prisma.schoolPaymentMethod.create({
      data: {
        tenantId: tenant.id,
        title: 'СБП / перевод',
        paymentUrl: 'https://example.com/pay/dragon-academy',
        isDefault: true,
        sortOrder: 0,
        isActive: true,
      },
    });
  }
  for (const membershipId of [monthlyMembership.id, quarterlyMembership.id, visitsMembership.id]) {
    await prisma.schoolPaymentMethodMembership.upsert({
      where: {
        methodId_membershipId: { methodId: paymentMethod.id, membershipId },
      },
      create: { methodId: paymentMethod.id, membershipId },
      update: {},
    });
  }
  console.log('✅ School payment method ready');

  // ---------------------------------------------------------------------------
  // Достижения
  // ---------------------------------------------------------------------------
  const achievementSeeds = [
    {
      title: 'Yellow Belt',
      description: 'Первый пояс',
      date: new Date('2023-06-15'),
      type: 'belt',
      clientIndex: 0,
    },
    {
      title: 'Orange Belt',
      description: 'Второй пояс',
      date: new Date('2023-09-20'),
      type: 'belt',
      clientIndex: 0,
    },
    {
      title: 'White Belt',
      description: 'Первый пояс',
      date: new Date('2023-07-10'),
      type: 'belt',
      clientIndex: 1,
    },
    {
      title: 'Tournament Winner',
      description: '1 место на юношеском турнире',
      date: new Date('2023-08-15'),
      type: 'award',
      clientIndex: 1,
    },
  ];

  for (const a of achievementSeeds) {
    const existing = await prisma.achievement.findFirst({
      where: {
        clientId: createdClients[a.clientIndex].id,
        title: a.title,
      },
    });
    if (!existing) {
      await prisma.achievement.create({
        data: {
          title: a.title,
          description: a.description,
          date: a.date,
          type: a.type,
          clientId: createdClients[a.clientIndex].id,
        },
      });
    }
  }
  console.log('✅ Achievements ready');

  // ---------------------------------------------------------------------------
  // Тренировки текущей недели + посещаемость
  // ---------------------------------------------------------------------------
  const today = new Date();
  const currentWeekStart = new Date(today);
  currentWeekStart.setHours(0, 0, 0, 0);
  currentWeekStart.setDate(today.getDate() - ((today.getDay() + 6) % 7)); // понедельник

  function atWeekDay(dayOffset: number, hour: number, minute = 0) {
    return new Date(
      currentWeekStart.getTime() +
        dayOffset * 24 * 60 * 60 * 1000 +
        hour * 60 * 60 * 1000 +
        minute * 60 * 1000
    );
  }

  const trainingSeeds = [
    {
      title: 'Adult Karate - Basic Techniques',
      description: 'Базовая техника и ката',
      startTime: atWeekDay(1, 18),
      endTime: atWeekDay(1, 19),
      branchId: branch1.id,
      groupId: group1.id,
      trainerId: trainerProfile1.id,
      hallId: hall1.id,
      clientIndexes: [0, 2],
    },
    {
      title: 'Youth Taekwondo - Forms Practice',
      description: 'Формы и базовая техника тхэквондо',
      startTime: atWeekDay(1, 16),
      endTime: atWeekDay(1, 17),
      branchId: branch1.id,
      groupId: group2.id,
      trainerId: trainerProfile2.id,
      hallId: hall2.id,
      clientIndexes: [1, 3],
    },
    {
      title: 'Advanced Karate - Sparring',
      description: 'Спарринг и кондиция',
      startTime: atWeekDay(2, 19),
      endTime: atWeekDay(2, 20, 30),
      branchId: branch2.id,
      groupId: group3.id,
      trainerId: trainerProfile1.id,
      hallId: null as string | null,
      clientIndexes: [] as number[],
    },
    {
      title: 'Kids Karate - Fun Training',
      description: 'Игровое занятие для детей',
      startTime: atWeekDay(3, 15),
      endTime: atWeekDay(3, 16),
      branchId: branch1.id,
      groupId: group2.id,
      trainerId: trainerProfile2.id,
      hallId: hall2.id,
      clientIndexes: [1, 3],
    },
    {
      title: 'Adult Self-Defense',
      description: 'Самооборона и ситуационная подготовка',
      startTime: atWeekDay(4, 18, 30),
      endTime: atWeekDay(4, 19, 30),
      branchId: branch2.id,
      groupId: group1.id,
      trainerId: trainerProfile1.id,
      hallId: null,
      clientIndexes: [0],
    },
  ];

  for (const t of trainingSeeds) {
    let training = await prisma.training.findFirst({
      where: {
        tenantId: tenant.id,
        title: t.title,
        startTime: t.startTime,
      },
    });
    if (!training) {
      training = await prisma.training.create({
        data: {
          title: t.title,
          description: t.description,
          startTime: t.startTime,
          endTime: t.endTime,
          isRecurring: true,
          recurrence: 'weekly',
          branchId: t.branchId,
          groupId: t.groupId,
          trainerId: t.trainerId,
          hallId: t.hallId,
          tenantId: tenant.id,
        },
      });
    }

    for (const idx of t.clientIndexes) {
      await prisma.attendance.upsert({
        where: {
          clientId_trainingId: {
            clientId: createdClients[idx].id,
            trainingId: training.id,
          },
        },
        create: {
          status: 'PRESENT',
          clientId: createdClients[idx].id,
          trainingId: training.id,
          tenantId: tenant.id,
          shouldCharge: true,
        },
        update: { status: 'PRESENT' },
      });
    }
  }
  console.log('✅ Trainings & attendance ready');

  // ---------------------------------------------------------------------------
  // Упражнения и шаблоны тренировок
  // ---------------------------------------------------------------------------
  async function ensureExercise(data: {
    title: string;
    description: string;
    category: string;
    exerciseType: string;
    sets?: number;
    reps?: number;
    difficulty?: string;
  }) {
    let exercise = await prisma.exercise.findFirst({
      where: { tenantId: tenant!.id, title: data.title },
    });
    if (!exercise) {
      exercise = await prisma.exercise.create({
        data: {
          ...data,
          tenantId: tenant!.id,
          createdByUserId: trainer1User.id,
          tags: JSON.stringify(['seed', data.category]),
        },
      });
    }
    return exercise;
  }

  const exWarmup = await ensureExercise({
    title: 'Разминка суставов',
    description: 'Круговые движения суставов, 5–7 минут',
    category: 'Разминка',
    exerciseType: 'Растяжка',
    difficulty: 'лёгкий',
  });
  const exPunch = await ensureExercise({
    title: 'Прямой удар рукой',
    description: 'Отработка ой-цуки на месте и в движении',
    category: 'Техника',
    exerciseType: 'Силовое',
    sets: 3,
    reps: 20,
    difficulty: 'средний',
  });
  const exKick = await ensureExercise({
    title: 'Мае-гери',
    description: 'Прямой удар ногой, контроль высоты и равновесия',
    category: 'Техника',
    exerciseType: 'Силовое',
    sets: 3,
    reps: 15,
    difficulty: 'средний',
  });

  let warmupTemplate = await prisma.workoutTemplate.findFirst({
    where: { tenantId: tenant.id, kind: 'WARMUP', title: 'Стандартная разминка' },
  });
  if (!warmupTemplate) {
    warmupTemplate = await prisma.workoutTemplate.create({
      data: {
        tenantId: tenant.id,
        kind: 'WARMUP',
        title: 'Стандартная разминка',
        createdByUserId: trainer1User.id,
        items: {
          create: [{ exerciseId: exWarmup.id, sortOrder: 0, durationSec: 420 }],
        },
      },
    });
  }

  let workoutTemplate = await prisma.workoutTemplate.findFirst({
    where: { tenantId: tenant.id, kind: 'WORKOUT', title: 'Базовая техника карате' },
  });
  if (!workoutTemplate) {
    workoutTemplate = await prisma.workoutTemplate.create({
      data: {
        tenantId: tenant.id,
        kind: 'WORKOUT',
        title: 'Базовая техника карате',
        createdByUserId: trainer1User.id,
        items: {
          create: [
            { exerciseId: exPunch.id, sortOrder: 0, sets: 3, reps: 20 },
            { exerciseId: exKick.id, sortOrder: 1, sets: 3, reps: 15 },
          ],
        },
      },
    });
  }
  console.log('✅ Exercises & workout templates ready');

  // ---------------------------------------------------------------------------
  // Чаты школы
  // ---------------------------------------------------------------------------
  const trainersThreadKey = `trainers:${tenant.id}`;
  await prisma.chatThread.upsert({
    where: { threadKey: trainersThreadKey },
    create: {
      tenantId: tenant.id,
      type: 'TRAINERS',
      threadKey: trainersThreadKey,
      lastMessageAt: new Date(),
    },
    update: {},
  });

  const clientAdminKey = `client_admin:${createdClients[0].id}`;
  const clientAdminThread = await prisma.chatThread.upsert({
    where: { threadKey: clientAdminKey },
    create: {
      tenantId: tenant.id,
      type: 'CLIENT_ADMIN',
      threadKey: clientAdminKey,
      clientId: createdClients[0].id,
      lastMessageAt: new Date(),
    },
    update: {},
  });

  const existingMsg = await prisma.chatMessage.findFirst({
    where: { threadId: clientAdminThread.id, body: 'Добро пожаловать в Dragon Academy!' },
  });
  if (!existingMsg) {
    await prisma.chatMessage.create({
      data: {
        threadId: clientAdminThread.id,
        tenantId: tenant.id,
        kind: 'TEXT',
        body: 'Добро пожаловать в Dragon Academy!',
        authorType: 'USER',
        authorUserId: admin.id,
      },
    });
  }
  console.log('✅ Chat threads ready');

  // ---------------------------------------------------------------------------
  // Промокоды и реферальные ссылки
  // ---------------------------------------------------------------------------
  let promoCodeAdmin = await prisma.promoCodeAdmin.findFirst({
    where: { email: 'promo-admin@dragonacademy.com', tenantId: tenant.id },
  });
  if (!promoCodeAdmin) {
    promoCodeAdmin = await prisma.promoCodeAdmin.create({
      data: {
        name: 'Promo Code Manager',
        email: 'promo-admin@dragonacademy.com',
        password: hashedPassword,
        phone: '+7-900-000-0200',
        isActive: true,
        tenantId: tenant.id,
      },
    });
    console.log('✅ Created promo code admin:', promoCodeAdmin.email);
  } else {
    console.log('✅ Promo code admin already exists:', promoCodeAdmin.email);
  }

  let marketer = await prisma.marketer.findFirst({
    where: { email: 'marketer@dragonacademy.com', tenantId: tenant.id },
  });
  if (!marketer) {
    marketer = await prisma.marketer.create({
      data: {
        name: 'Marketing Specialist',
        email: 'marketer@dragonacademy.com',
        password: hashedPassword,
        phone: '+7-900-000-0201',
        type: 'MARKETER',
        isActive: true,
        tenantId: tenant.id,
      },
    });
    console.log('✅ Created marketer:', marketer.email);
  } else {
    console.log('✅ Marketer already exists:', marketer.email);
  }

  let mediaPartner = await prisma.marketer.findFirst({
    where: { email: 'media-partner@dragonacademy.com', tenantId: tenant.id },
  });
  if (!mediaPartner) {
    mediaPartner = await prisma.marketer.create({
      data: {
        name: 'Media Partner',
        email: 'media-partner@dragonacademy.com',
        password: hashedPassword,
        phone: '+7-900-000-0202',
        type: 'MEDIA_PARTNER',
        isActive: true,
        tenantId: tenant.id,
      },
    });
    console.log('✅ Created media partner:', mediaPartner.email);
  } else {
    console.log('✅ Media partner already exists:', mediaPartner.email);
  }

  const promo = await prisma.promoCode.upsert({
    where: { code: 'DRAGON10' },
    create: {
      code: 'DRAGON10',
      description: 'Скидка 10% для новых учеников',
      discountType: 'percent',
      discountValue: 10,
      usageLimit: 100,
      isActive: true,
      validFrom: new Date(),
      validUntil: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
      tenantId: tenant.id,
      marketerId: marketer.id,
    },
    update: { isActive: true, marketerId: marketer.id },
  });

  await prisma.referralLink.upsert({
    where: { code: 'dragon-ref' },
    create: {
      code: 'dragon-ref',
      name: 'Основная реферальная ссылка',
      description: 'Демо-ссылка маркетолога',
      url: `http://localhost:3000/r/${promo.code}`,
      isActive: true,
      tenantId: tenant.id,
      marketerId: marketer.id,
    },
    update: { isActive: true, marketerId: marketer.id },
  });
  console.log('✅ Promo codes & referral links ready');

  // ---------------------------------------------------------------------------
  // Служебный тенант + platform staff
  // ---------------------------------------------------------------------------
  await prisma.tenant.upsert({
    where: { subdomain: '__platform_internal__' },
    create: {
      name: 'Платформа (служебный тенант)',
      subdomain: '__platform_internal__',
      email: 'platform-internal-system@crm.local',
    },
    update: {},
  });
  console.log('✅ Platform internal tenant ready');

  let platformStaffReady = false;
  try {
    const platformStaffSeeds = [
      { email: 'support@platform.local', role: 'SUPPORT', firstName: 'Support', lastName: 'Agent' },
      { email: 'designer@platform.local', role: 'DESIGNER', firstName: 'Design', lastName: 'Pro' },
      { email: 'security@platform.local', role: 'SECURITY', firstName: 'Security', lastName: 'Officer' },
    ];
    for (const s of platformStaffSeeds) {
      const existing = await prisma.platformStaffUser.findUnique({ where: { email: s.email } });
      if (!existing) {
        await prisma.platformStaffUser.create({
          data: {
            email: s.email,
            password: hashedPassword,
            firstName: s.firstName,
            lastName: s.lastName,
            role: s.role,
            mustChangePassword: false,
          },
        });
        console.log('✅ Created platform staff:', s.email, s.role);
      }
    }
    platformStaffReady = true;
  } catch (e: unknown) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2021') {
      console.warn(
        '⚠️  Пропуск сида platform staff: в БД нет таблицы platform_staff_users.\n' +
          '   Примените миграции: npx prisma migrate deploy\n' +
          '   Затем снова: npx prisma db seed'
      );
    } else {
      throw e;
    }
  }

  console.log('🎉 Database seeding completed successfully!');
  console.log('\n📋 Test Accounts (password for all: password123)');
  console.log('Owner:            owner@dragonacademy.com');
  console.log('Admin:            admin@dragonacademy.com');
  console.log('Trainer 1:        trainer1@dragonacademy.com');
  console.log('Trainer 2:        trainer2@dragonacademy.com');
  console.log('Promo Code Admin: promo-admin@dragonacademy.com');
  console.log('Marketer:         marketer@dragonacademy.com');
  console.log('Media Partner:    media-partner@dragonacademy.com');
  console.log('Client portal:    john.smith@email.com (и другие клиенты сида)');
  console.log('Parent portal:    parent.davis@email.com / parent.brown@email.com');
  console.log('Super Admin:      admin@platform.com');
  if (platformStaffReady) {
    console.log('Platform SUPPORT: support@platform.local');
    console.log('Platform DESIGNER: designer@platform.local');
    console.log('Platform SECURITY: security@platform.local');
  }
  console.log('\n🏢 Tenant subdomain:', TENANT_SUBDOMAIN);
  console.log('📦 Subscription: BUSINESS (granted)');
  console.log('🏷  Promo: DRAGON10');
  console.log('\n🔗 Login: http://localhost:3000/auth');
}

main()
  .catch((e) => {
    console.error('❌ Seeding failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
