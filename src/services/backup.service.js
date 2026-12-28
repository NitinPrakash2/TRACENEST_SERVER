import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { getSupabase } from '../config/supabase.js';
import { logger } from '../utils/logger.js';

const gzipAsync = promisify(zlib.gzip);

const BACKUP_DIR = path.resolve(process.cwd(), process.env.BACKUP_DIR || 'backups');
const RETENTION_COUNT = Math.max(1, Number.parseInt(process.env.BACKUP_RETENTION_COUNT, 10) || 14);
const INTERVAL_HOURS = Math.max(1, Number.parseInt(process.env.BACKUP_INTERVAL_HOURS, 10) || 24);

// Intentionally excludes `github_connections` so encrypted OAuth tokens are not dumped to disk
const BACKUP_TABLES = [
  'repositories',
  'analysis_jobs',
  'api_endpoints',
  'db_models',
  'db_relationships',
  'impact_reports',
  'pr_analyses',
  'bug_investigations',
  'test_suggestions',
  'ai_conversations',
  'ai_messages',
];

let backupTimer = null;
let backupInProgress = false;

async function ensureBackupDir() {
  await fs.mkdir(BACKUP_DIR, { recursive: true });
}

export async function listBackups() {
  await ensureBackupDir();
  const entries = await fs.readdir(BACKUP_DIR, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json.gz')) continue;
    const fullPath = path.join(BACKUP_DIR, entry.name);
    const stat = await fs.stat(fullPath);
    files.push({
      fileName: entry.name,
      sizeBytes: stat.size,
      createdAt: stat.mtime.toISOString(),
    });
  }

  return files.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

async function pruneOldBackups() {
  const backups = await listBackups();
  if (backups.length <= RETENTION_COUNT) return 0;

  const toDelete = backups.slice(RETENTION_COUNT);
  for (const item of toDelete) {
    await fs.unlink(path.join(BACKUP_DIR, item.fileName)).catch(() => {});
  }
  return toDelete.length;
}

export async function runDatabaseBackup(trigger = 'scheduled') {
  if (backupInProgress) {
    return { skipped: true, reason: 'A backup is already in progress.' };
  }
  backupInProgress = true;
  const startedAt = Date.now();

  try {
    await ensureBackupDir();
    const supabase = getSupabase();

    const tableEntries = await Promise.all(
      BACKUP_TABLES.map(async (table) => {
        const { data, error } = await supabase.from(table).select('*');
        if (error) {
          logger.warn(`Backup warning for table "${table}": ${error.message}`);
          return [table, { rows: [], error: error.message }];
        }
        return [table, { rows: data || [], count: (data || []).length }];
      })
    );

    const tables = Object.fromEntries(tableEntries);
    const counts = Object.fromEntries(
      tableEntries.map(([name, info]) => [name, info.count ?? 0])
    );

    const payload = {
      service: 'tracenest-server',
      trigger,
      createdAt: new Date().toISOString(),
      counts,
      tables,
    };

    const jsonBuffer = Buffer.from(JSON.stringify(payload), 'utf8');
    const compressed = await gzipAsync(jsonBuffer, { level: zlib.constants.Z_BEST_SPEED });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `tracenest-backup-${stamp}.json.gz`;
    await fs.writeFile(path.join(BACKUP_DIR, fileName), compressed);

    const pruned = await pruneOldBackups();
    const durationMs = Date.now() - startedAt;

    logger.info(
      `Backup created: ${fileName} (${compressed.length} bytes compressed, ${durationMs}ms, pruned ${pruned})`
    );

    return {
      fileName,
      trigger,
      rawBytes: jsonBuffer.length,
      compressedBytes: compressed.length,
      counts,
      prunedCount: pruned,
      durationMs,
      createdAt: payload.createdAt,
    };
  } finally {
    backupInProgress = false;
  }
}

export function startAutomatedBackupScheduler() {
  if (process.env.AUTO_BACKUP_ENABLED === 'false') {
    logger.info('Automated backups disabled (AUTO_BACKUP_ENABLED=false).');
    return;
  }
  if (backupTimer) return;

  const intervalMs = INTERVAL_HOURS * 60 * 60 * 1000;
  logger.info(
    `Automated backups scheduled every ${INTERVAL_HOURS}h (keeping latest ${RETENTION_COUNT} archives in ${BACKUP_DIR}).`
  );

  // Schedule recurring backups (unref so tests/process exit cleanly)
  backupTimer = setInterval(() => {
    runDatabaseBackup('scheduled').catch((err) => {
      logger.error(`Scheduled backup failed: ${err.message}`);
    });
  }, intervalMs);

  if (typeof backupTimer.unref === 'function') {
    backupTimer.unref();
  }
}
