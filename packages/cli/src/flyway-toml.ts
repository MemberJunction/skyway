/**
 * @module flyway-toml
 * Translates parsed Flyway 10+ `flyway.toml` configuration objects into
 * Skyway's partial configuration shape.
 */

import {
  DatabaseConfig,
  DatabaseConnectionOptions,
  MigrationConfig,
  TransactionMode,
} from '@memberjunction/skyway-core';
import {
  ParseJdbcSqlServerUrl,
  ParsedJdbcSqlServerUrl,
  UnsupportedJdbcUrlSchemeError,
} from './jdbc-url';

/**
 * Partial Skyway configuration returned by config file loaders before
 * CLI flags, environment variables, and built-in defaults are merged.
 */
export interface PartialSkywayConfig {
  Database?: Partial<DatabaseConfig>;
  Migrations?: Partial<MigrationConfig>;
  Placeholders?: Record<string, string>;
  TransactionMode?: TransactionMode;
  DryRun?: boolean;
  Verbose?: boolean;
}

/**
 * Options for `TranslateFlywayToml`.
 */
export interface FlywayTomlTranslateOptions {
  /** Callback for non-fatal warnings (defaults to `console.warn`) */
  onWarning?: (message: string) => void;

  /** Originating filename used in diagnostic messages (defaults to `'flyway.toml'`) */
  fileName?: string;

  /** Resolved path to the originating config file, if known */
  filePath?: string;

  /** Whether the file was loaded via automatic discovery rather than `--config` */
  autoDiscovered?: boolean;
}

/**
 * Matches a multi-character URI-like scheme prefix such as `classpath:`,
 * `filesystem:`, or `s3:`, while leaving single-letter Windows drive paths
 * like `C:\migrations` unmatched.
 */
const LOCATION_SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]+):/;

/**
 * Translates a parsed `flyway.toml` object into a Skyway-shape partial config.
 *
 * - Validates that `[environments.*]` exists.
 * - Selects `[environments.<name>]` via `[flyway].environment` (defaults to `default`).
 * - Parses `[environments.<active>].url` via `ParseJdbcSqlServerUrl`.
 * - Maps supported `[flyway].*` keys into `Migrations.*`.
 * - Strips `filesystem:` from `[flyway].locations`, hard-errors on `classpath:` or
 *   other unrecognised prefixes.
 * - Imports `[flyway.placeholders].*` verbatim (unprefixed).
 * - Warns and ignores unrecognised keys instead of failing.
 *
 * @param parsed - Raw object parsed from a `flyway.toml` file
 * @param options - Optional warning handler and filename override
 * @returns Partial Skyway configuration ready to merge with env vars and CLI flags
 */
export function TranslateFlywayToml(
  parsed: unknown,
  options?: FlywayTomlTranslateOptions
): PartialSkywayConfig {
  const warn = options?.onWarning ?? ((msg: string) => console.warn(msg));
  const fileName = options?.fileName ?? 'flyway.toml';

  if (!isPlainRecord(parsed)) {
    throw new Error(`${fileName} must contain a TOML table at the top level.`);
  }

  for (const key of Object.keys(parsed)) {
    if (key !== 'environments' && key !== 'flyway') {
      warn(`Ignoring unrecognised top-level key "${key}" in ${fileName}`);
    }
  }

  const environmentsRaw = parsed.environments;
  if (!isPlainRecord(environmentsRaw)) {
    throw new Error(
      `${fileName} has no \`[environments.*]\` block; expected at least \`[environments.default]\``
    );
  }

  const availableEnvs = Object.keys(environmentsRaw).filter((name) =>
    isPlainRecord(environmentsRaw[name])
  );
  if (availableEnvs.length === 0) {
    throw new Error(
      `${fileName} has no \`[environments.*]\` block; expected at least \`[environments.default]\``
    );
  }

  const flywayRaw = parsed.flyway;
  if (flywayRaw !== undefined && !isPlainRecord(flywayRaw)) {
    throw new Error(`Invalid [flyway] section in ${fileName}: expected a table.`);
  }
  const flyway: Record<string, unknown> = isPlainRecord(flywayRaw) ? flywayRaw : {};

  let activeEnvName = 'default';
  if (flyway.environment !== undefined) {
    if (typeof flyway.environment !== 'string' || flyway.environment.trim() === '') {
      throw new Error(
        `Invalid [flyway].environment in ${fileName}: expected a non-empty string.`
      );
    }
    activeEnvName = flyway.environment;
  }

  const activeEnvRaw = environmentsRaw[activeEnvName];
  if (!isPlainRecord(activeEnvRaw)) {
    throw new Error(
      `Environment "${activeEnvName}" not found in ${fileName}. Available environments: ${availableEnvs.join(', ')}.`
    );
  }

  const explicitDefaultSchema =
    typeof flyway.defaultSchema === 'string' && flyway.defaultSchema.trim() !== ''
      ? flyway.defaultSchema
      : undefined;

  const database = translateEnvironmentBlock(
    activeEnvRaw,
    activeEnvName,
    fileName,
    options?.filePath,
    options?.autoDiscovered ?? false,
    warn,
    explicitDefaultSchema
  );
  const { migrations, placeholders } = translateFlywayBlock(
    flyway,
    fileName,
    warn,
    explicitDefaultSchema
  );

  const result: PartialSkywayConfig = {};
  if (database !== undefined) {
    result.Database = database;
  }
  if (migrations !== undefined) {
    result.Migrations = migrations;
  }
  if (placeholders !== undefined) {
    result.Placeholders = placeholders;
  }
  return result;
}

function translateEnvironmentBlock(
  envBlock: Record<string, unknown>,
  envName: string,
  fileName: string,
  filePath: string | undefined,
  autoDiscovered: boolean,
  warn: (message: string) => void,
  explicitDefaultSchema: string | undefined
): Partial<DatabaseConfig> | undefined {
  const db: Partial<DatabaseConfig> = {};
  let hasDbField = false;

  for (const [key, value] of Object.entries(envBlock)) {
    switch (key) {
      case 'url': {
        if (typeof value !== 'string') {
          throw new Error(
            `Invalid [environments.${envName}].url in ${fileName}: expected a string.`
          );
        }
        let parsedUrl: ParsedJdbcSqlServerUrl;
        try {
          parsedUrl = ParseJdbcSqlServerUrl(value);
        } catch (err) {
          if (err instanceof UnsupportedJdbcUrlSchemeError) {
            throw formatUnsupportedJdbcUrlError(
              err,
              envName,
              fileName,
              filePath,
              autoDiscovered
            );
          }
          throw err;
        }
        for (const urlWarning of parsedUrl.Warnings) {
          warn(urlWarning);
        }
        db.Server = parsedUrl.Server;
        db.Port = parsedUrl.Port;
        if (parsedUrl.Database !== undefined) {
          db.Database = parsedUrl.Database;
        }
        // Apply Microsoft SQL Server JDBC Driver 10.2+ defaults when omitted from the URL
        // so migrating Flyway 10+ users do not silently lose TLS encryption or certificate validation.
        const dbOptions: DatabaseConnectionOptions = {
          Encrypt: parsedUrl.Options?.Encrypt ?? true,
          TrustServerCertificate: parsedUrl.Options?.TrustServerCertificate ?? false,
        };
        if (parsedUrl.Options?.ConnectionTimeout !== undefined) {
          dbOptions.ConnectionTimeout = parsedUrl.Options.ConnectionTimeout;
        }
        db.Options = dbOptions;
        hasDbField = true;
        break;
      }
      case 'user': {
        if (typeof value !== 'string') {
          throw new Error(
            `Invalid [environments.${envName}].user in ${fileName}: expected a string.`
          );
        }
        db.User = value;
        hasDbField = true;
        break;
      }
      case 'password': {
        if (typeof value !== 'string') {
          throw new Error(
            `Invalid [environments.${envName}].password in ${fileName}: expected a string.`
          );
        }
        db.Password = value;
        hasDbField = true;
        break;
      }
      case 'schemas': {
        warn(
          formatIgnoredSchemasWarning(
            `[environments.${envName}].schemas`,
            value,
            fileName,
            explicitDefaultSchema
          )
        );
        break;
      }
      default: {
        warn(`Ignoring unrecognised key "[environments.${envName}].${key}" in ${fileName}`);
        break;
      }
    }
  }

  return hasDbField ? db : undefined;
}

function translateFlywayBlock(
  flyway: Record<string, unknown>,
  fileName: string,
  warn: (message: string) => void,
  explicitDefaultSchema: string | undefined
): {
  migrations?: Partial<MigrationConfig>;
  placeholders?: Record<string, string>;
} {
  const migrations: Partial<MigrationConfig> = {};
  let hasMigrationsField = false;
  let placeholders: Record<string, string> | undefined;

  for (const [key, value] of Object.entries(flyway)) {
    switch (key) {
      case 'environment': {
        // Already consumed to select the active [environments.<name>] block.
        break;
      }
      case 'locations': {
        if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
          throw new Error(
            `Invalid [flyway].locations in ${fileName}: expected an array of strings.`
          );
        }
        migrations.Locations = value.map((entry) => translateLocation(entry, fileName));
        hasMigrationsField = true;
        break;
      }
      case 'defaultSchema': {
        if (typeof value !== 'string') {
          throw new Error(
            `Invalid [flyway].defaultSchema in ${fileName}: expected a string.`
          );
        }
        migrations.DefaultSchema = value;
        hasMigrationsField = true;
        break;
      }
      case 'table': {
        if (typeof value !== 'string') {
          throw new Error(`Invalid [flyway].table in ${fileName}: expected a string.`);
        }
        migrations.HistoryTable = value;
        hasMigrationsField = true;
        break;
      }
      case 'baselineOnMigrate': {
        migrations.BaselineOnMigrate = parseFlywayBoolean(
          value,
          '[flyway].baselineOnMigrate',
          fileName
        );
        hasMigrationsField = true;
        break;
      }
      case 'baselineVersion': {
        if (typeof value === 'string') {
          migrations.BaselineVersion = value;
        } else if (typeof value === 'number' && Number.isFinite(value)) {
          migrations.BaselineVersion = String(value);
        } else {
          throw new Error(
            `Invalid [flyway].baselineVersion in ${fileName}: expected a string or number.`
          );
        }
        hasMigrationsField = true;
        break;
      }
      case 'outOfOrder': {
        migrations.OutOfOrder = parseFlywayBoolean(value, '[flyway].outOfOrder', fileName);
        hasMigrationsField = true;
        break;
      }
      case 'placeholders': {
        if (!isPlainRecord(value)) {
          throw new Error(
            `Invalid [flyway.placeholders] in ${fileName}: expected a table.`
          );
        }
        const imported: Record<string, string> = {};
        for (const [pKey, pValue] of Object.entries(value)) {
          if (typeof pValue === 'string') {
            imported[pKey] = pValue;
          } else if (
            (typeof pValue === 'number' && Number.isFinite(pValue)) ||
            typeof pValue === 'boolean'
          ) {
            imported[pKey] = String(pValue);
          } else {
            throw new Error(
              `Invalid placeholder "[flyway.placeholders].${pKey}" in ${fileName}: expected a string, number, or boolean.`
            );
          }
        }
        placeholders = imported;
        break;
      }
      case 'schemas': {
        warn(
          formatIgnoredSchemasWarning('[flyway].schemas', value, fileName, explicitDefaultSchema)
        );
        break;
      }
      default: {
        warn(`Ignoring unrecognised [flyway] key "${key}" in ${fileName}`);
        break;
      }
    }
  }

  return {
    migrations: hasMigrationsField ? migrations : undefined,
    placeholders,
  };
}

function translateLocation(location: string, fileName: string): string {
  const match = LOCATION_SCHEME_PATTERN.exec(location);
  if (!match) {
    return location;
  }

  const prefix = match[1];
  const lowerPrefix = prefix.toLowerCase();
  if (lowerPrefix === 'filesystem') {
    return location.slice(prefix.length + 1);
  }
  if (lowerPrefix === 'classpath') {
    throw new Error(
      `Unsupported migration location "${location}" in ${fileName}: classpath: locations are a JVM concept and are not supported by Skyway — convert to a filesystem: path (e.g. "filesystem:./migrations").`
    );
  }
  throw new Error(
    `Unsupported migration location "${location}" in ${fileName}: unrecognised prefix "${prefix}:". Skyway supports "filesystem:" or plain filesystem paths.`
  );
}

function parseFlywayBoolean(value: unknown, keyPath: string, fileName: string): boolean {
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
  throw new Error(`Invalid ${keyPath} in ${fileName}: expected a boolean.`);
}

function formatIgnoredSchemasWarning(
  keyPath: string,
  value: unknown,
  fileName: string,
  explicitDefaultSchema: string | undefined
): string {
  if (explicitDefaultSchema !== undefined) {
    return (
      `Ignoring ${keyPath} in ${fileName}: Skyway does not support multi-schema management ` +
      `and will only manage [flyway].defaultSchema ("${explicitDefaultSchema}").`
    );
  }
  const firstSchema = extractFirstSchemaName(value);
  if (firstSchema !== undefined) {
    return (
      `Ignoring ${keyPath} in ${fileName}: Skyway does not support multi-schema management ` +
      `and will fall back to default schema "dbo" because [flyway].defaultSchema is not set ` +
      `(unlike Flyway, which defaults to the first entry "${firstSchema}"). ` +
      `Set [flyway].defaultSchema = "${firstSchema}" explicitly (or pass --schema) ` +
      `so Skyway targets the expected schema and history table.`
    );
  }
  return (
    `Ignoring ${keyPath} in ${fileName}: Skyway does not support multi-schema management ` +
    `and will fall back to default schema "dbo" because [flyway].defaultSchema is not set. ` +
    `Set [flyway].defaultSchema explicitly (or pass --schema) to target a non-dbo schema.`
  );
}

function extractFirstSchemaName(value: unknown): string | undefined {
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim() !== '') {
    return value[0].trim();
  }
  if (typeof value === 'string') {
    const first = value.split(',')[0]?.trim();
    if (first) {
      return first;
    }
  }
  return undefined;
}

function formatUnsupportedJdbcUrlError(
  err: UnsupportedJdbcUrlSchemeError,
  envName: string,
  fileName: string,
  filePath: string | undefined,
  autoDiscovered: boolean
): Error {
  const prefix = err.Scheme
    ? `Unsupported JDBC URL scheme "${err.Scheme}"`
    : 'Unsupported JDBC URL';
  const sourceLabel = filePath ? `"${filePath}"` : fileName;
  const location = autoDiscovered
    ? `in auto-discovered config file ${sourceLabel}`
    : `in ${sourceLabel}`;
  const workaround = autoDiscovered
    ? ' If you are targeting PostgreSQL or configuring Skyway via CLI flags/environment variables, add a skyway.json (even {}) or skyway.toml so it takes precedence over flyway.toml, or pass --config <path>.'
    : '';
  return new Error(
    `${prefix} ${location} ([environments.${envName}].url): only jdbc:sqlserver:// URLs are supported.${workaround}`
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
