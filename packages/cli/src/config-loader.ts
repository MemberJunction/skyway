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
    ?? (process.env.SKYWAY_DIALECT || undefined)
    ?? fileConfig?.Database?.Dialect
    ?? 'sqlserver';
  if (dialectStr !== 'sqlserver' && dialectStr !== 'postgresql') {
    throw new Error(
      `Invalid database dialect ${JSON.stringify(dialectStr)}: expected "sqlserver" or "postgresql".`
    );
  }
  const dialect: DatabaseDialect = dialectStr;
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
      return loadFile(fullPath, false);
    }
    throw new Error(`Config file not found: ${fullPath}`);
  }

  // Search for config files
  for (const name of CONFIG_FILE_NAMES) {
    const fullPath = path.join(cwd, name);
    if (fs.existsSync(fullPath)) {
      return loadFile(fullPath, true);
    }
  }

  return null;
}

/**
 * Options controlling environment variable interpolation.
 */
export interface InterpolateEnvVarsOptions {
  /**
   * When true (used for `flyway.toml`), also accepts Flyway's `${env.VAR}`
   * environment-variable resolver syntax in addition to `${VAR}`.
   */
  allowEnvPrefix?: boolean;

  /**
   * Optional originating config file path included in missing-variable errors.
   */
  sourceFile?: string;

  /**
   * When true, indicates the config file was loaded via automatic discovery
   * rather than an explicit `--config` flag.
   */
  autoDiscovered?: boolean;

  /**
   * Optional trailing guidance appended to missing-variable errors (e.g. how
   * to bypass an auto-discovered `flyway.toml`).
   */
  bypassHint?: string;
}

/**
 * Recursively interpolates `${VAR}` references in string values using `env`.
 *
 * - Strings: every `${VAR}` (and `${env.VAR}` when `allowEnvPrefix` is true)
 *   is replaced with the corresponding value from `env`; throws an error
 *   naming the variable if it is undefined.
 * - Arrays: recursed element-wise.
 * - Plain objects: recursed value-wise; keys are never interpolated.
 * - All other values (numbers, booleans, null, undefined, functions, class
 *   instances): returned unchanged.
 */
export function interpolateEnvVars(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  options: InterpolateEnvVarsOptions = {}
): unknown {
  if (typeof value === 'string') {
    const sourceContext = options.sourceFile
      ? options.autoDiscovered
        ? `auto-discovered config file "${options.sourceFile}"`
        : `config file "${options.sourceFile}"`
      : 'configuration';
    const trailingHint = options.bypassHint ? ` ${options.bypassHint}` : '';

    return value.replace(/\$\{([^}]+)\}/g, (_match, rawVarName: string) => {
      if (options.allowEnvPrefix && rawVarName.startsWith('env.')) {
        const strippedName = rawVarName.slice('env.'.length);
        if (strippedName.length > 0 && env[strippedName] !== undefined) {
          return env[strippedName];
        }
        if (env[rawVarName] !== undefined) {
          return env[rawVarName];
        }
        const displayName = strippedName.length > 0 ? strippedName : rawVarName;
        throw new Error(
          `Environment variable "${displayName}" (referenced as "\${${rawVarName}}") in ${sourceContext} is not defined.${trailingHint}`
        );
      }
      const resolved = env[rawVarName];
      if (resolved === undefined) {
        throw new Error(
          `Environment variable "${rawVarName}" referenced in ${sourceContext} is not defined.${trailingHint}`
        );
      }
      return resolved;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateEnvVars(item, env, options));
  }
  if (isPlainObject(value)) {
    const interpolated: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      interpolated[key] = interpolateEnvVars(val, env, options);
    }
    return interpolated;
  }
  return value;
}

const AUTO_DISCOVERED_FLYWAY_BYPASS_HINT =
  'If you do not want Skyway to load this auto-discovered flyway.toml (for example, when targeting PostgreSQL or configuring via CLI flags/environment variables), add a skyway.json (even {}) or skyway.toml so it takes precedence, or pass --config <path>.';

/**
 * Interpolates `${VAR}` and Flyway's `${env.VAR}` references for a parsed
 * `flyway.toml` document while leaving inactive `[environments.<other>]` blocks
 * untouched so referencing another environment's secrets does not fail the
 * active run.
 */
function interpolateFlywayToml(
  parsed: unknown,
  env: NodeJS.ProcessEnv = process.env,
  sourceContext?: { sourceFile?: string; autoDiscovered?: boolean }
): unknown {
  if (!isPlainObject(parsed)) {
    return parsed;
  }

  const flywayOptions: InterpolateEnvVarsOptions = {
    allowEnvPrefix: true,
    sourceFile: sourceContext?.sourceFile,
    autoDiscovered: sourceContext?.autoDiscovered,
    bypassHint: sourceContext?.autoDiscovered ? AUTO_DISCOVERED_FLYWAY_BYPASS_HINT : undefined,
  };
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (key !== 'environments') {
      result[key] = interpolateEnvVars(val, env, flywayOptions);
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
        envKey === activeEnvName ? interpolateEnvVars(envVal, env, flywayOptions) : envVal;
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
function loadFile(filePath: string, autoDiscovered: boolean): PartialSkywayConfig {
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
      const interpolated = interpolateFlywayToml(parsed, process.env, {
        sourceFile: filePath,
        autoDiscovered,
      });
      return TranslateFlywayToml(interpolated, {
        fileName: path.basename(filePath),
        filePath,
        autoDiscovered,
      });
    }

    const interpolated = interpolateEnvVars(parsed, process.env, {
      sourceFile: filePath,
      autoDiscovered,
    });
    const normalized = normalizeConfigKeys(interpolated);
    validateSkywayTomlShape(normalized, filePath);
    return toPartialSkywayConfig(normalized, filePath);
  }

  let raw: unknown;
  if (lowerPath.endsWith('.json')) {
    const content = fs.readFileSync(filePath, 'utf-8');
    raw = JSON.parse(content);
  } else {
    // JS/CJS files
    raw = require(filePath);
  }

  const interpolated = interpolateEnvVars(raw, process.env, {
    sourceFile: filePath,
    autoDiscovered,
  });
  const normalized = normalizeConfigKeys(interpolated);
  return toPartialSkywayConfig(normalized, filePath);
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
    // Recursively normalize nested objects, but skip Placeholders and SSL objects
    // (placeholder keys are user-defined and SSL keys are native TLS options)
    if ((mappedKey === 'Placeholders' || mappedKey === 'SSL') && isPlainObject(value)) {
      normalized[mappedKey] = value;
    } else {
      normalized[mappedKey] = normalizeConfigKeys(value);
    }
  }
  return normalized;
}

function toPartialSkywayConfig(normalized: unknown, filePath: string): PartialSkywayConfig {
  if (!isPlainObject(normalized)) {
    throw new Error(
      `Invalid Skyway configuration in "${filePath}": expected an object or TOML table at the top level.`
    );
  }

  const config: PartialSkywayConfig = {};

  if (normalized.Database != null) {
    if (!isPlainObject(normalized.Database)) {
      throw new Error(`Invalid Database in "${filePath}": expected an object.`);
    }
    const rawDb = normalized.Database;
    const db: Partial<DatabaseConfig> = {};
    if (rawDb.Dialect != null) {
      if (rawDb.Dialect === 'sqlserver' || rawDb.Dialect === 'postgresql') {
        db.Dialect = rawDb.Dialect;
      } else {
        throw new Error(
          `Invalid Database.Dialect in "${filePath}": expected "sqlserver" or "postgresql", got ${formatInvalidValue(rawDb.Dialect)}.`
        );
      }
    }
    if (rawDb.Server != null) {
      db.Server = parseStringField(rawDb.Server, 'Database.Server', filePath);
    }
    if (rawDb.Port != null) {
      db.Port = parsePortField(rawDb.Port, 'Database.Port', filePath);
    }
    if (rawDb.Database != null) {
      db.Database = parseStringField(rawDb.Database, 'Database.Database', filePath);
    }
    if (rawDb.User != null) {
      db.User = parseStringField(rawDb.User, 'Database.User', filePath);
    }
    if (rawDb.Password != null) {
      if (typeof rawDb.Password !== 'string') {
        throw new Error(
          `Invalid Database.Password in "${filePath}": expected a string, got ${describeValueType(rawDb.Password)}.`
        );
      }
      db.Password = rawDb.Password;
    }
    if (rawDb.Options != null) {
      if (!isPlainObject(rawDb.Options)) {
        throw new Error(`Invalid Database.Options in "${filePath}": expected an object.`);
      }
      const rawOpts = rawDb.Options;
      const opts: DatabaseConnectionOptions = {};
      if (rawOpts.Encrypt != null) {
        opts.Encrypt = parseBooleanField(rawOpts.Encrypt, 'Database.Options.Encrypt', filePath);
      }
      if (rawOpts.TrustServerCertificate != null) {
        opts.TrustServerCertificate = parseBooleanField(
          rawOpts.TrustServerCertificate,
          'Database.Options.TrustServerCertificate',
          filePath
        );
      }
      if (rawOpts.EnableArithAbort != null) {
        opts.EnableArithAbort = parseBooleanField(
          rawOpts.EnableArithAbort,
          'Database.Options.EnableArithAbort',
          filePath
        );
      }
      if (rawOpts.RequestTimeout != null) {
        opts.RequestTimeout = parseNonNegativeTimeoutField(
          rawOpts.RequestTimeout,
          'Database.Options.RequestTimeout',
          filePath
        );
      }
      if (rawOpts.LockTimeout != null) {
        opts.LockTimeout = parseLockTimeoutField(
          rawOpts.LockTimeout,
          'Database.Options.LockTimeout',
          filePath
        );
      }
      if (rawOpts.ConnectionTimeout != null) {
        opts.ConnectionTimeout = parseNonNegativeTimeoutField(
          rawOpts.ConnectionTimeout,
          'Database.Options.ConnectionTimeout',
          filePath
        );
      }
      if (rawOpts.SSL != null) {
        if (typeof rawOpts.SSL === 'boolean') {
          opts.SSL = rawOpts.SSL;
        } else if (typeof rawOpts.SSL === 'string') {
          opts.SSL = parseBooleanField(rawOpts.SSL, 'Database.Options.SSL', filePath);
        } else if (isPlainObject(rawOpts.SSL)) {
          opts.SSL = rawOpts.SSL;
        } else {
          throw new Error(
            `Invalid Database.Options.SSL in "${filePath}": expected a boolean or SSL options object, got ${formatInvalidValue(rawOpts.SSL)}.`
          );
        }
      }
      db.Options = opts;
    }
    config.Database = db;
  }

  if (normalized.Migrations != null) {
    if (!isPlainObject(normalized.Migrations)) {
      throw new Error(`Invalid Migrations in "${filePath}": expected an object.`);
    }
    const rawMig = normalized.Migrations;
    const mig: Partial<MigrationConfig> = {};
    if (rawMig.Locations != null) {
      if (Array.isArray(rawMig.Locations) && rawMig.Locations.every((l) => typeof l === 'string')) {
        mig.Locations = rawMig.Locations;
      } else {
        throw new Error(
          `Invalid Migrations.Locations in "${filePath}": expected an array of strings, got ${formatInvalidValue(rawMig.Locations)}.`
        );
      }
    }
    if (rawMig.DefaultSchema != null) {
      mig.DefaultSchema = parseStringField(
        rawMig.DefaultSchema,
        'Migrations.DefaultSchema',
        filePath
      );
    }
    if (rawMig.HistoryTable != null) {
      mig.HistoryTable = parseStringField(
        rawMig.HistoryTable,
        'Migrations.HistoryTable',
        filePath
      );
    }
    if (rawMig.BaselineVersion != null) {
      if (typeof rawMig.BaselineVersion === 'string') {
        mig.BaselineVersion = rawMig.BaselineVersion;
      } else if (typeof rawMig.BaselineVersion === 'number' && Number.isFinite(rawMig.BaselineVersion)) {
        mig.BaselineVersion = String(rawMig.BaselineVersion);
      } else {
        throw new Error(
          `Invalid Migrations.BaselineVersion in "${filePath}": expected a string or number, got ${formatInvalidValue(rawMig.BaselineVersion)}.`
        );
      }
    }
    if (rawMig.BaselineOnMigrate != null) {
      mig.BaselineOnMigrate = parseBooleanField(
        rawMig.BaselineOnMigrate,
        'Migrations.BaselineOnMigrate',
        filePath
      );
    }
    if (rawMig.OutOfOrder != null) {
      mig.OutOfOrder = parseBooleanField(
        rawMig.OutOfOrder,
        'Migrations.OutOfOrder',
        filePath
      );
    }
    config.Migrations = mig;
  }

  if (normalized.Placeholders != null) {
    if (!isPlainObject(normalized.Placeholders)) {
      throw new Error(`Invalid Placeholders in "${filePath}": expected an object.`);
    }
    const placeholders: Record<string, string> = {};
    for (const [k, v] of Object.entries(normalized.Placeholders)) {
      if (v == null) {
        continue;
      }
      if (typeof v === 'string') {
        placeholders[k] = v;
      } else if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') {
        placeholders[k] = String(v);
      } else {
        throw new Error(
          `Invalid Placeholders.${k} in "${filePath}": expected a string, number, or boolean, got ${formatInvalidValue(v)}.`
        );
      }
    }
    config.Placeholders = placeholders;
  }

  if (normalized.TransactionMode != null) {
    if (normalized.TransactionMode === 'per-run' || normalized.TransactionMode === 'per-migration') {
      config.TransactionMode = normalized.TransactionMode as TransactionMode;
    } else {
      throw new Error(
        `Invalid TransactionMode in "${filePath}": expected "per-run" or "per-migration", got ${formatInvalidValue(normalized.TransactionMode)}.`
      );
    }
  }
  if (normalized.DryRun != null) {
    config.DryRun = parseBooleanField(normalized.DryRun, 'DryRun', filePath);
  }
  if (normalized.Verbose != null) {
    config.Verbose = parseBooleanField(normalized.Verbose, 'Verbose', filePath);
  }

  return config;
}

function parseStringField(value: unknown, fieldPath: string, filePath: string): string {
  if (typeof value === 'string') {
    return value;
  }
  throw new Error(
    `Invalid ${fieldPath} in "${filePath}": expected a string, got ${formatInvalidValue(value)}.`
  );
}

function parseBooleanField(value: unknown, fieldPath: string, filePath: string): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') {
      return true;
    }
    if (lower === 'false') {
      return false;
    }
  }
  throw new Error(
    `Invalid ${fieldPath} in "${filePath}": expected a boolean ("true" or "false"), got ${formatInvalidValue(value)}.`
  );
}

function parsePortField(value: unknown, fieldPath: string, filePath: string): number {
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 1 && value <= 65535) {
      return value;
    }
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        return parsed;
      }
    }
  }
  throw new Error(
    `Invalid ${fieldPath} in "${filePath}": expected an integer port between 1 and 65535, got ${formatInvalidValue(value)}.`
  );
}

function parseNonNegativeTimeoutField(value: unknown, fieldPath: string, filePath: string): number {
  if (typeof value === 'number') {
    if (Number.isFinite(value) && value >= 0) {
      return value;
    }
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  throw new Error(
    `Invalid ${fieldPath} in "${filePath}": expected a non-negative number of milliseconds, got ${formatInvalidValue(value)}.`
  );
}

function parseLockTimeoutField(value: unknown, fieldPath: string, filePath: string): number {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      return value;
    }
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  throw new Error(
    `Invalid ${fieldPath} in "${filePath}": expected an integer number of milliseconds, got ${formatInvalidValue(value)}.`
  );
}

function describeValueType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

function formatInvalidValue(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  return describeValueType(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
