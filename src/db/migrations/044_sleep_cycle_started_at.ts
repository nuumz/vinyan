/**
 * Migration 044 — rename `sleep_cycle_runs.startedAt` to `started_at`.
 *
 * 001 created the column in camelCase while every reader and writer
 * (`PatternStore`, `agent-profile-store`) uses `started_at`, so each sleep
 * cycle failed on its first INSERT and nothing it feeds (skills, rules,
 * worker lifecycle) ever ran on a real database.
 *
 * Idempotent: does nothing when the column already has the right name.
 */
import type { Database } from 'bun:sqlite';
import type { Migration } from './migration-runner.ts';

export const migration044: Migration = {
  version: 44,
  description: 'rename sleep_cycle_runs.startedAt to started_at',
  up(db: Database) {
    const columns = db.query('PRAGMA table_info(sleep_cycle_runs)').all() as Array<{ name: string }>;
    if (columns.some((c) => c.name === 'startedAt')) {
      db.exec('ALTER TABLE sleep_cycle_runs RENAME COLUMN startedAt TO started_at');
    }
  },
};
