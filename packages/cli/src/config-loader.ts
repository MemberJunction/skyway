/**
 * @module config-loader
 * Loads Skyway configuration from files and environment variables.
 *
 * Configuration is loaded in order of precedence (highest first):
 * 1. CLI flags (passed directly)
 * 2. Environment variables
 * 3. Config file (skyway.json, skyway.config.json, skyway.toml, flyway.toml, skyway.config.js, skyway.config.cjs)
 * 4. .env file (via dotenv)
 * 5. Built-in defaults
 */

import * as fs from 'fs';
import * as path from 'path';
import { parse as parseToml } from 'smol-toml';
import {
  SkywayConfig,
  DatabaseConfig,
  DatabaseConnectionOptions,
  DatabaseDialect,
  DatabaseProvider,
  MigrationConfig,
  TransactionMode,
} from '@memberjunction/skyway-core';
import { PartialSkywayConfig, TranslateFlywayToml } from './flyway-toml';

/**
 * Configuration file names searched in order.
 */
const CONFIG_FILE_NAMES = [
  'skyway.json',
  'skyway.config.json',
  'skyway.toml',
  'flyway.toml',
  'skyway.config.js',
  'skyway.config.cjs',
];

const SKYWAY_TOP_LEVEL_KEYS = new Set([
  'Database',
  'Migrations',
  'Placeholders',
  'TransactionMode',
  'DryRun',
  'Verbose',
]);

/**
 * CLI options that can override config file settings.
 */
export interface CLIOptions {
  /** Database dialect: sqlserver or postgresql */
  Dialect?: string;

  /** Database server hostname */
  Server?: string;

  /** Database server port */
  Port?: number;

  /** Database name */
  Database?: string;

  /** Database user */
  User?: string;

  /** Database password */
  Password?: string;

  /** Migration locations (comma-separated paths) */
  Locations?: string;

  /** Default schema name */
  Schema?: string;

  /** History table name */
  Table?: string;

  /** Baseline version */
  BaselineVersion?: string;

  /** Whether to auto-baseline */
  BaselineOnMigrate?: boolean;

  /** Transaction mode */
  TransactionMode?: string;

  /** Trust server certificate */
  TrustServerCertificate?: boolean;

  /** Path to config file */
  Config?: string;

  /** Placeholders in key=value format */
  Placeholders?: string[];

  /** Dry-run mode */
  DryRun?: boolean;

  /** Verbose output mode */
  Verbose?: boolean;
}

/**
 * Loads and merges configuration from all sources.
 *
 * @param cliOptions - Options passed via CLI flags
 * @param cwd - Working directory for config file discovery
 * @returns Merged SkywayConfig
 * @throws Error if required configuration is missing
 */
export function LoadConfig(cliOptions: CLIOptions, cwd: string = process.cwd()): SkywayConfig {
  // Load .env file if present
  try {
    require('dotenv').config({ path: path.join(cwd, '.env') });
  } catch {
    // dotenv is optional
  }

  // Load config file
  const fileConfig = loadConfigFile(cliOptions.Config, cwd);

  // Resolve dialect first — it affects defaults for port and schema
  const dialectStr = cliOptions.Dialect
    ?? process.env.SKYWAY_DIALECT
    ?? fileConfig?.Database?.Dialect
    ?? 'sqlserver';
  const dialect: DatabaseDialect = dialectStr === 'postgresql' ? 'postgresql' : 'sqlserver';
  const defaultPort = dialect === 'postgresql' ? 5432 : 1433;
  const defaultSchema = dialect === 'postgresql' ? 'public' : 'dbo';

  // Merge: CLI > env > file > defaults
  const server = cliOptions.Server
    ?? process.env.SKYWAY_SERVER ?? process.env.DB_HOST
    ?? fileConfig?.Database?.Server
    ?? 'localhost';

  const port = cliOptions.Port
    ?? (process.env.SKYWAY_PORT ? parseInt(process.env.SKYWAY_PORT) : undefined)
    ?? (process.env.DB_PORT ? parseInt(process.env.DB_PORT) : undefined)
    ?? fileConfig?.Database?.Port
    ?? defaultPort;

  const database = cliOptions.Database
    ?? process.env.SKYWAY_DATABASE ?? process.env.DB_DATABASE
    ?? fileConfig?.Database?.Database;

  const user = cliOptions.User
    ?? process.env.SKYWAY_USER ?? process.env.DB_USER
    ?? fileConfig?.Database?.User;

  const password = cliOptions.Password
    ?? process.env.SKYWAY_PASSWORD ?? process.env.DB_PASSWORD
    ?? fileConfig?.Database?.Password;

  if (!database) {
    throw new Error('Database name is required. Set via --database, SKYWAY_DATABASE env var, or config file.');
  }
  if (!user) {
    throw new Error('Database user is required. Set via --user, SKYWAY_USER env var, or config file.');
  }
  if (!password) {
    throw new Error('Database password is required. Set via --password, SKYWAY_PASSWORD env var, or config file.');
  }

  const locations = cliOptions.Locations
    ? cliOptions.Locations.split(',').map((l) => l.trim())
    : fileConfig?.Migrations?.Locations ?? ['./migrations'];

  const schema = cliOptions.Schema
    ?? process.env.SKYWAY_SCHEMA
    ?? fileConfig?.Migrations?.DefaultSchema
    ?? defaultSchema;

  // Parse placeholders from CLI (key=value pairs)
  const placeholders: Record<string, string> = { ...fileConfig?.Placeholders };
  if (cliOptions.Placeholders) {
    for (const p of cliOptions.Placeholders) {
      const eqIdx = p.indexOf('=');
      if (eqIdx > 0) {
        placeholders[p.substring(0, eqIdx)] = p.substring(eqIdx + 1);
      }
    }
  }

  const dbConfig = {
    Dialect: dialect,
    Server: server,
    Port: port,
    Database: database,
    User: user,
    Password: password,
    Options: {
      TrustServerCertificate: cliOptions.TrustServerCertificate
        ?? fileConfig?.Database?.Options?.TrustServerCertificate
        ?? true,
      Encrypt: fileConfig?.Database?.Options?.Encrypt ?? false,
      EnableArithAbort: fileConfig?.Database?.Options?.EnableArithAbort,
      RequestTimeout: fileConfig?.Database?.Options?.RequestTimeout ?? 300_000,
      LockTimeout: fileConfig?.Database?.Options?.LockTimeout,
      ConnectionTimeout: fileConfig?.Database?.Options?.ConnectionTimeout,
      SSL: fileConfig?.Database?.Options?.SSL,
    },
  };

  // Create the appropriate database provider based on dialect
  const provider = createProvider(dialect, dbConfig);

  return {
    Database: dbConfig,
    Provider: provider,
    Migrations: {
      Locations: locations,
      DefaultSchema: schema,
      HistoryTable: cliOptions.Table
        ?? fileConfig?.Migrations?.HistoryTable
        ?? 'flyway_schema_history',
      BaselineVersion: cliOptions.BaselineVersion
        ?? fileConfig?.Migrations?.BaselineVersion
        ?? '1',
      BaselineOnMigrate: cliOptions.BaselineOnMigrate
        ?? fileConfig?.Migrations?.BaselineOnMigrate
        ?? false,
      OutOfOrder: fileConfig?.Migrations?.OutOfOrder ?? false,
    },
    Placeholders: placeholders,
    TransactionMode: (cliOptions.TransactionMode as 'per-run' | 'per-migration')
      ?? fileConfig?.TransactionMode
      ?? 'per-run',
    DryRun: cliOptions.DryRun ?? fileConfig?.DryRun ?? false,
    Verbose: cliOptions.Verbose ?? fileConfig?.Verbose ?? false,
  };
}

/**
 * Creates the appropriate database provider based on the dialect.
 */
function createProvider(dialect: DatabaseDialect, dbConfig: SkywayConfig['Database']): DatabaseProvider {
  if (dialect === 'postgresql') {
    const { PostgresProvider } = require('@memberjunction/skyway-postgres');
    return new PostgresProvider(dbConfig);
  } else {
    const { SqlServerProvider } = require('@memberjunction/skyway-sqlserver');
    return new SqlServerProvider(dbConfig);
  }
}

/**
 * Searches for and loads a config file.
 */
function loadConfigFile(
  explicitPath: string | undefined,
  cwd: string
): PartialSkywayConfig | null {
  if (explicitPath) {
    const fullPath = path.resolve(cwd, explicitPath);
    if (fs.existsSync(fullPath)) {
      return loadFile(fullPath);
    }
    throw new Error(`Config file not found: ${fullPath}`);
  }

  // Search for config files
  for (const name of CONFIG_FILE_NAMES) {
    const fullPath = path.join(cwd, name);
    if (fs.existsSync(fullPath)) {
      return loadFile(fullPath);
    }
  }

  return null;
}

/**
 * Recursively interpolates `${VAR}` references in string values using `env`.
 *
 * - Strings: every `${VAR}` is replaced with `env[VAR]`; throws an error
 *   naming `VAR` if `env[VAR]` is undefined.
 * - Arrays: recursed element-wise.
 * - Plain objects: recursed value-wise; keys are never interpolated.
 * - All other values (numbers, booleans, null, undefined, functions, class
 *   instances): returned unchanged.
 */
export function interpolateEnvVars(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env
): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([^}]+)\}/g, (_match, varName: string) => {
      const resolved = env[varName];
      if (resolved === undefined) {
        throw new Error(
          `Environment variable "${varName}" referenced in configuration is not defined.`
        );
      }
      return resolved;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateEnvVars(item, env));
  }
  if (isPlainObject(value)) {
    const interpolated: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      interpolated[key] = interpolateEnvVars(val, env);
    }
    return interpolated;
  }
  return value;
}

/**
 * Interpolates `${VAR}` references for a parsed `flyway.toml` document while
 * leaving inactive `[environments.<other>]` blocks untouched so referencing
 * another environment's secrets does not fail the active run.
 */
function interpolateFlywayToml(
  parsed: unknown,
  env: NodeJS.ProcessEnv = process.env
): unknown {
  if (!isPlainObject(parsed)) {
    return parsed;
  }

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (key !== 'environments') {
      result[key] = interpolateEnvVars(val, env);
    }
  }

  const flywaySection = isPlainObject(result.flyway) ? result.flyway : undefined;
  const activeEnvName =
    flywaySection && typeof flywaySection.environment === 'string' && flywaySection.environment.trim() !== ''
      ? flywaySection.environment
      : 'default';

  if (isPlainObject(parsed.environments)) {
    const environments: Record<string, unknown> = {};
    for (const [envKey, envVal] of Object.entries(parsed.environments)) {
      environments[envKey] =
        envKey === activeEnvName ? interpolateEnvVars(envVal, env) : envVal;
    }
    result.environments = environments;
  } else if (parsed.environments !== undefined) {
    result.environments = parsed.environments;
  }

  return result;
}

/**
 * Loads a single config file (TOML, JSON, or JS/CJS).
 */
function loadFile(filePath: string): PartialSkywayConfig {
  const lowerPath = filePath.toLowerCase();

  if (lowerPath.endsWith('.toml')) {
    const content = fs.readFileSync(filePath, 'utf-8');
    let parsed: unknown;
    try {
      parsed = parseToml(content);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to parse TOML config file "${filePath}": ${detail}`);
    }

    // Format shape is determined strictly by filename (never by file contents).
    if (path.basename(filePath).toLowerCase() === 'flyway.toml') {
      const interpolated = interpolateFlywayToml(parsed);
      return TranslateFlywayToml(interpolated, { fileName: path.basename(filePath) });
    }

    const interpolated = interpolateEnvVars(parsed);
    const normalized = normalizeConfigKeys(interpolated);
    validateSkywayTomlShape(normalized, filePath);
    return toPartialSkywayConfig(normalized);
  }

  let raw: unknown;
  if (lowerPath.endsWith('.json')) {
    const content = fs.readFileSync(filePath, 'utf-8');
    raw = JSON.parse(content);
  } else {
    // JS/CJS files
    raw = require(filePath);
  }

  const interpolated = interpolateEnvVars(raw);
  const normalized = normalizeConfigKeys(interpolated);
  return toPartialSkywayConfig(normalized);
}

/**
 * Validates that a Skyway-shape TOML file only contains known Skyway top-level keys.
 */
function validateSkywayTomlShape(normalized: unknown, filePath: string): void {
  if (!isPlainObject(normalized)) {
    throw new Error(`Invalid Skyway configuration in "${filePath}": expected a top-level table.`);
  }
  const unknownKeys = Object.keys(normalized).filter((key) => !SKYWAY_TOP_LEVEL_KEYS.has(key));
  if (unknownKeys.length > 0) {
    const flywayHint = unknownKeys.some((k) => k === 'environments' || k === 'flyway')
      ? ' If this is a Flyway configuration, rename the file to flyway.toml.'
      : '';
    throw new Error(
      `Invalid Skyway configuration in "${filePath}": unknown top-level key(s): ${unknownKeys.join(', ')}.${flywayHint}`
    );
  }
}

/**
 * Known config key mappings from camelCase to PascalCase.
 * Supports both casings in JSON and TOML config files.
 */
const KEY_MAP: Record<string, string> = {
  dialect: 'Dialect',
  database: 'Database',
  server: 'Server',
  port: 'Port',
  user: 'User',
  password: 'Password',
  options: 'Options',
  encrypt: 'Encrypt',
  trustServerCertificate: 'TrustServerCertificate',
  enableArithAbort: 'EnableArithAbort',
  requestTimeout: 'RequestTimeout',
  lockTimeout: 'LockTimeout',
  connectionTimeout: 'ConnectionTimeout',
  ssl: 'SSL',
  migrations: 'Migrations',
  locations: 'Locations',
  defaultSchema: 'DefaultSchema',
  historyTable: 'HistoryTable',
  baselineVersion: 'BaselineVersion',
  baselineOnMigrate: 'BaselineOnMigrate',
  outOfOrder: 'OutOfOrder',
  placeholders: 'Placeholders',
  transactionMode: 'TransactionMode',
  dryRun: 'DryRun',
  verbose: 'Verbose',
};

/**
 * Recursively normalizes config object keys from camelCase to PascalCase.
 * Keys already in PascalCase are left unchanged. Unknown keys are preserved as-is
 * (important for user-defined placeholder names).
 */
function normalizeConfigKeys(obj: unknown): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(normalizeConfigKeys);
  }
  if (!isPlainObject(obj)) {
    return obj;
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const mappedKey = KEY_MAP[key] ?? key;
    // Recursively normalize nested objects, but skip Placeholders values
    // (placeholder keys are user-defined and should not be normalized)
    if (mappedKey === 'Placeholders' && isPlainObject(value)) {
      normalized[mappedKey] = value;
    } else {
      normalized[mappedKey] = normalizeConfigKeys(value);
    }
  }
  return normalized;
}

function toPartialSkywayConfig(normalized: unknown): PartialSkywayConfig {
  if (!isPlainObject(normalized)) {
    return {};
  }

  const config: PartialSkywayConfig = {};

  if (isPlainObject(normalized.Database)) {
    const rawDb = normalized.Database;
    const db: Partial<DatabaseConfig> = {};
    if (rawDb.Dialect === 'sqlserver' || rawDb.Dialect === 'postgresql') {
      db.Dialect = rawDb.Dialect;
    }
    if (typeof rawDb.Server === 'string') {
      db.Server = rawDb.Server;
    }
    if (typeof rawDb.Port === 'number') {
      db.Port = rawDb.Port;
    }
    if (typeof rawDb.Database === 'string') {
      db.Database = rawDb.Database;
    }
    if (typeof rawDb.User === 'string') {
      db.User = rawDb.User;
    }
    if (typeof rawDb.Password === 'string') {
      db.Password = rawDb.Password;
    }
    if (isPlainObject(rawDb.Options)) {
      const rawOpts = rawDb.Options;
      const opts: DatabaseConnectionOptions = {};
      if (typeof rawOpts.Encrypt === 'boolean') {
        opts.Encrypt = rawOpts.Encrypt;
      }
      if (typeof rawOpts.TrustServerCertificate === 'boolean') {
        opts.TrustServerCertificate = rawOpts.TrustServerCertificate;
      }
      if (typeof rawOpts.EnableArithAbort === 'boolean') {
        opts.EnableArithAbort = rawOpts.EnableArithAbort;
      }
      if (typeof rawOpts.RequestTimeout === 'number') {
        opts.RequestTimeout = rawOpts.RequestTimeout;
      }
      if (typeof rawOpts.LockTimeout === 'number') {
        opts.LockTimeout = rawOpts.LockTimeout;
      }
      if (typeof rawOpts.ConnectionTimeout === 'number') {
        opts.ConnectionTimeout = rawOpts.ConnectionTimeout;
      }
      if (typeof rawOpts.SSL === 'boolean' || isPlainObject(rawOpts.SSL)) {
        opts.SSL = rawOpts.SSL;
      }
      db.Options = opts;
    }
    config.Database = db;
  }

  if (isPlainObject(normalized.Migrations)) {
    const rawMig = normalized.Migrations;
    const mig: Partial<MigrationConfig> = {};
    if (Array.isArray(rawMig.Locations) && rawMig.Locations.every((l) => typeof l === 'string')) {
      mig.Locations = rawMig.Locations;
    }
    if (typeof rawMig.DefaultSchema === 'string') {
      mig.DefaultSchema = rawMig.DefaultSchema;
    }
    if (typeof rawMig.HistoryTable === 'string') {
      mig.HistoryTable = rawMig.HistoryTable;
    }
    if (typeof rawMig.BaselineVersion === 'string') {
      mig.BaselineVersion = rawMig.BaselineVersion;
    }
    if (typeof rawMig.BaselineOnMigrate === 'boolean') {
      mig.BaselineOnMigrate = rawMig.BaselineOnMigrate;
    }
    if (typeof rawMig.OutOfOrder === 'boolean') {
      mig.OutOfOrder = rawMig.OutOfOrder;
    }
    config.Migrations = mig;
  }

  if (isPlainObject(normalized.Placeholders)) {
    const placeholders: Record<string, string> = {};
    for (const [k, v] of Object.entries(normalized.Placeholders)) {
      if (typeof v === 'string') {
        placeholders[k] = v;
      } else if (typeof v === 'number' || typeof v === 'boolean') {
        placeholders[k] = String(v);
      }
    }
    config.Placeholders = placeholders;
  }

  if (normalized.TransactionMode === 'per-run' || normalized.TransactionMode === 'per-migration') {
    config.TransactionMode = normalized.TransactionMode as TransactionMode;
  }
  if (typeof normalized.DryRun === 'boolean') {
    config.DryRun = normalized.DryRun;
  }
  if (typeof normalized.Verbose === 'boolean') {
    config.Verbose = normalized.Verbose;
  }

  return config;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
