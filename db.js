import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { QUESTIONS } from './questions.js'

const isPostgres = Boolean(process.env.DATABASE_URL)
let sqlite
let pool

if (isPostgres) {
  const { Pool } = await import('pg')
  pool = new Pool({ connectionString: process.env.DATABASE_URL })
} else {
  const databasePath = resolve(process.env.DATABASE_PATH || 'data/exam-monitor.sqlite')
  mkdirSync(dirname(databasePath), { recursive: true })
  sqlite = new DatabaseSync(databasePath)
  sqlite.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
}

function postgresSql(sql) {
  let parameter = 0
  return sql.replace(/\?/g, () => `$${++parameter}`)
}

function makeExecutor(client, postgres = isPostgres) {
  if (postgres) {
    return {
      async all(sql, parameters = []) {
        const result = await client.query(postgresSql(sql), parameters)
        return result.rows
      },
      async get(sql, parameters = []) {
        const result = await client.query(postgresSql(sql), parameters)
        return result.rows[0]
      },
      async run(sql, parameters = []) {
        const result = await client.query(postgresSql(sql), parameters)
        return { changes: result.rowCount }
      },
    }
  }

  return {
    async all(sql, parameters = []) {
      return client.prepare(sql).all(...parameters)
    },
    async get(sql, parameters = []) {
      return client.prepare(sql).get(...parameters)
    },
    async run(sql, parameters = []) {
      const result = client.prepare(sql).run(...parameters)
      return { changes: result.changes }
    },
  }
}

const database = makeExecutor(isPostgres ? pool : sqlite)

export const all = database.all
export const get = database.get
export const run = database.run

export async function transaction(work) {
  if (isPostgres) {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(makeExecutor(client))
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  sqlite.exec('BEGIN IMMEDIATE')
  try {
    const result = await work(makeExecutor(sqlite, false))
    sqlite.exec('COMMIT')
    return result
  } catch (error) {
    sqlite.exec('ROLLBACK')
    throw error
  }
}

export async function initializeDatabase() {
  const schema = `
    CREATE TABLE IF NOT EXISTS questions (
      id INTEGER PRIMARY KEY,
      category TEXT NOT NULL,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL,
      correct_index INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      candidate_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      disabled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS exam_sessions (
      id TEXT PRIMARY KEY,
      invite_id TEXT NOT NULL UNIQUE REFERENCES invites(id),
      candidate_name TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      submitted_at TEXT,
      score INTEGER,
      total INTEGER,
      answers_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES exam_sessions(id),
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      detail TEXT NOT NULL,
      notification_status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_session_time_idx ON events(session_id, occurred_at);
    CREATE INDEX IF NOT EXISTS sessions_started_idx ON exam_sessions(started_at);
  `

  if (isPostgres) {
    for (const statement of schema.split(';').map((item) => item.trim()).filter(Boolean)) {
      await pool.query(statement)
    }
  } else {
    sqlite.exec(schema)
  }

  for (const question of QUESTIONS) {
    await run(
      'INSERT INTO questions (id, category, question, options_json, correct_index) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
      [
        question.id,
        question.category,
        question.question,
        JSON.stringify(question.options),
        question.answer,
      ],
    )
  }
}

export async function closeDatabase() {
  if (pool) await pool.end()
  sqlite?.close()
}

export const databaseKind = isPostgres ? 'postgres' : 'sqlite'
