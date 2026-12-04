-- CreateTable
CREATE TABLE `enquiries` (
    `id` VARCHAR(36) NOT NULL,
    `source` VARCHAR(20) NOT NULL,
    `fullName` VARCHAR(120) NOT NULL,
    `company` VARCHAR(160) NOT NULL,
    `email` VARCHAR(254) NOT NULL,
    `phone` VARCHAR(40) NOT NULL DEFAULT '',
    `country` VARCHAR(120) NOT NULL,
    `interests` JSON NOT NULL,
    `volume` VARCHAR(80) NOT NULL DEFAULT '',
    `oilCategory` VARCHAR(80) NOT NULL DEFAULT '',
    `organicPreference` VARCHAR(40) NOT NULL DEFAULT '',
    `format` VARCHAR(60) NOT NULL DEFAULT '',
    `targetSpec` VARCHAR(300) NOT NULL DEFAULT '',
    `message` TEXT NOT NULL,
    `ip` VARCHAR(64) NULL,
    `mailed` BOOLEAN NOT NULL DEFAULT false,
    `handledAt` DATETIME(3) NULL,
    `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `enquiries_receivedAt_idx`(`receivedAt`),
    INDEX `enquiries_handledAt_receivedAt_idx`(`handledAt`, `receivedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
