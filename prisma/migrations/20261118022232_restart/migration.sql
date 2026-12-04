/*
  Warnings:

  - You are about to drop the column `categoryId` on the `clients` table. All the data in the column will be lost.
  - You are about to drop the `client_categories` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "client_categories" DROP CONSTRAINT "client_categories_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "clients" DROP CONSTRAINT "clients_categoryId_fkey";

-- DropIndex
DROP INDEX "admin_audit_logs_action_idx";

-- DropIndex
DROP INDEX "admin_audit_logs_createdAt_idx";

-- AlterTable
ALTER TABLE "client_standards" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "clients" DROP COLUMN "categoryId";

-- AlterTable
ALTER TABLE "groups" ALTER COLUMN "monthlyPaymentAmount" SET DATA TYPE DECIMAL(65,30),
ALTER COLUMN "trainerMonthlyPercentage" SET DATA TYPE DECIMAL(65,30),
ALTER COLUMN "trainerPerVisitPercentage" SET DATA TYPE DECIMAL(65,30),
ALTER COLUMN "trainerPerVisitAmount" SET DATA TYPE DECIMAL(65,30);

-- AlterTable
ALTER TABLE "marketer_chat_threads" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "marketer_closing_docs" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "marketer_leads" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "marketer_tasks" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "membership_groups" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "notification_preferences" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "payments" ALTER COLUMN "originalAmount" SET DATA TYPE DECIMAL(65,30);

-- AlterTable
ALTER TABLE "platform_publications" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "platform_school_offers" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "portal_push_subscriptions" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "site_feedback" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "tester_push_subscriptions" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "trainings" ALTER COLUMN "price" SET DATA TYPE DECIMAL(65,30),
ALTER COLUMN "trainerEarningValue" SET DATA TYPE DECIMAL(65,30);

-- AlterTable
ALTER TABLE "vacancies" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "vacancy_applications" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- DropTable
DROP TABLE "client_categories";

-- CreateIndex
CREATE INDEX "attendances_tenantId_createdAt_idx" ON "attendances"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "attendances_tenantId_trainingId_idx" ON "attendances"("tenantId", "trainingId");

-- CreateIndex
CREATE INDEX "attendances_tenantId_status_idx" ON "attendances"("tenantId", "status");

-- CreateIndex
CREATE INDEX "attendances_tenantId_clientId_idx" ON "attendances"("tenantId", "clientId");

-- CreateIndex
CREATE INDEX "branches_tenantId_isActive_idx" ON "branches"("tenantId", "isActive");

-- CreateIndex
CREATE INDEX "clients_tenantId_isActive_idx" ON "clients"("tenantId", "isActive");

-- CreateIndex
CREATE INDEX "clients_tenantId_firstName_lastName_idx" ON "clients"("tenantId", "firstName", "lastName");

-- CreateIndex
CREATE INDEX "clients_tenantId_email_idx" ON "clients"("tenantId", "email");

-- CreateIndex
CREATE INDEX "clients_tenantId_phone_idx" ON "clients"("tenantId", "phone");

-- CreateIndex
CREATE INDEX "clients_tenantId_createdAt_idx" ON "clients"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "group_memberships_clientId_isActive_idx" ON "group_memberships"("clientId", "isActive");

-- CreateIndex
CREATE INDEX "group_memberships_groupId_isActive_idx" ON "group_memberships"("groupId", "isActive");

-- CreateIndex
CREATE INDEX "groups_tenantId_isActive_idx" ON "groups"("tenantId", "isActive");

-- CreateIndex
CREATE INDEX "groups_tenantId_branchId_idx" ON "groups"("tenantId", "branchId");

-- CreateIndex
CREATE INDEX "groups_tenantId_trainerId_idx" ON "groups"("tenantId", "trainerId");

-- CreateIndex
CREATE INDEX "payments_tenantId_status_idx" ON "payments"("tenantId", "status");

-- CreateIndex
CREATE INDEX "payments_tenantId_clientId_idx" ON "payments"("tenantId", "clientId");

-- CreateIndex
CREATE INDEX "payments_tenantId_dueDate_idx" ON "payments"("tenantId", "dueDate");

-- CreateIndex
CREATE INDEX "payments_tenantId_createdAt_idx" ON "payments"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "payments_tenantId_status_paidAt_idx" ON "payments"("tenantId", "status", "paidAt");

-- CreateIndex
CREATE INDEX "payments_tenantId_clientId_groupId_periodKey_idx" ON "payments"("tenantId", "clientId", "groupId", "periodKey");

-- CreateIndex
CREATE INDEX "staff_tasks_tenantId_projectKey_idx" ON "staff_tasks"("tenantId", "projectKey");

-- CreateIndex
CREATE INDEX "staff_tasks_tenantId_favorite_idx" ON "staff_tasks"("tenantId", "favorite");

-- CreateIndex
CREATE INDEX "staff_tasks_tenantId_archived_idx" ON "staff_tasks"("tenantId", "archived");

-- CreateIndex
CREATE INDEX "trainers_tenantId_isActive_idx" ON "trainers"("tenantId", "isActive");

-- CreateIndex
CREATE INDEX "trainers_tenantId_userId_idx" ON "trainers"("tenantId", "userId");

-- CreateIndex
CREATE INDEX "trainings_tenantId_startTime_idx" ON "trainings"("tenantId", "startTime");

-- CreateIndex
CREATE INDEX "trainings_tenantId_trainerId_startTime_idx" ON "trainings"("tenantId", "trainerId", "startTime");

-- CreateIndex
CREATE INDEX "trainings_tenantId_groupId_startTime_idx" ON "trainings"("tenantId", "groupId", "startTime");

-- CreateIndex
CREATE INDEX "trainings_trainerId_startTime_idx" ON "trainings"("trainerId", "startTime");

-- CreateIndex
CREATE INDEX "trainings_tenantId_isCancelled_idx" ON "trainings"("tenantId", "isCancelled");
