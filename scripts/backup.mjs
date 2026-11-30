/** 在线一致性备份：VACUUM INTO，不需要停服务。 */
import fs from 'node:fs';
import path from 'node:path';
import { openDb, backup } from '../lib/db.mjs';
import { config } from '../lib/config.mjs';

const db = openDb();
const dest = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(config.dataDir, 'backups', `agent-chat-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
try {
  backup(db, dest);
  console.log(`备份完成: ${dest} (${fs.statSync(dest).size} bytes)`);
} finally {
  db.close();
}
