import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createMailer } from "./modules/enquiries/mailer.js";
import { createDbStore, createFileStore } from "./modules/enquiries/storage.js";
import { createDb } from "./modules/studio/index.js";
import { logger } from "./shared/logger.js";

const config = loadConfig();

if (!config.DATABASE_URL) {
  logger.warn("[studio] DATABASE_URL is empty: OLIVED Studio is off. Enquiries still work.");
}

const db = config.DATABASE_URL ? createDb(config.DATABASE_URL) : undefined;
// Enquiries go to the database when there is one (admins read them in the Studio), else to a file.
const fileStore = createFileStore(config.DATA_DIR);

const app = createApp({
  config,
  store: db ? createDbStore(db, fileStore) : fileStore,
  mailer: createMailer(config),
  db,
});

// Express 5 reports bind failures (port in use) here instead of throwing.
app.listen(config.PORT, (err) => {
  if (err) throw err;
  logger.info(`OLIVED API listening on http://localhost:${config.PORT} (${config.NODE_ENV})`);
});
