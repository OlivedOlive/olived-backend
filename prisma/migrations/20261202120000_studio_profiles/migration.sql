-- AlterTable
ALTER TABLE `users` ADD COLUMN `username` VARCHAR(30) NULL,
    ADD COLUMN `avatarKey` VARCHAR(64) NULL,
    ADD COLUMN `avatarType` VARCHAR(20) NULL;

-- AlterTable
ALTER TABLE `organizations` ADD COLUMN `legalName` VARCHAR(200) NULL,
    ADD COLUMN `businessType` VARCHAR(40) NULL,
    ADD COLUMN `taxId` VARCHAR(60) NULL,
    ADD COLUMN `address` VARCHAR(500) NULL,
    ADD COLUMN `city` VARCHAR(120) NULL,
    ADD COLUMN `postalCode` VARCHAR(20) NULL,
    ADD COLUMN `phone` VARCHAR(40) NULL,
    ADD COLUMN `website` VARCHAR(200) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `users_username_key` ON `users`(`username`);
