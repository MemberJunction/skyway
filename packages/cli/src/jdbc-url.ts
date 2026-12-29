/**
 * @module jdbc-url
 * Pure parser for SQL Server JDBC URLs (`jdbc:sqlserver://...`).
 *
 * Translates JDBC authority and semicolon-separated properties into the
 * Skyway `DatabaseConfig` connection fields and collects warnings for
 * unrecognised properties instead of silently dropping them.
 */

/**
 * Connection options extracted from a SQL Server JDBC URL.
 */
export interface ParsedJdbcSqlServerOptions {
  /** Whether to encrypt the connection (`encrypt=true|false`) */
  Encrypt?: boolean;

  /** Whether to trust self-signed certificates (`trustServerCertificate=true|false`) */
  TrustServerCertificate?: boolean;

  /** Connection timeout in milliseconds (`loginTimeout` seconds × 1000) */
  ConnectionTimeout?: number;

  /** Application name (`applicationName=...`), parsed for future config support */
  AppName?: string;
}

/**
 * Result of parsing a SQL Server JDBC URL.
 */
export interface ParsedJdbcSqlServerUrl {
  /** Hostname or `host\instance` */
  Server: string;

  /** TCP port (defaults to 1433) */
  Port: number;

  /** Target database name (`databaseName=...`) */
  Database?: string;

  /** Parsed connection options, omitted if none were specified in the URL */
  Options?: ParsedJdbcSqlServerOptions;

  /** Non-fatal warnings for unrecognised JDBC properties that were skipped */
  Warnings: string[];
}

/**
 * Actionable error message for `integratedSecurity=true` (Windows integrated auth).
 */
export const INTEGRATED_SECURITY_ERROR_MESSAGE =
  'flyway.url contains integratedSecurity=true. Skyway does not support Windows integrated authentication — replace with a SQL login (`user`/`password`) in `[environments.X]`, or use a SQL Server user.';

const JDBC_SQLSERVER_PREFIX = 'jdbc:sqlserver://';
const DEFAULT_SQLSERVER_PORT = 1433;

/**
 * Parses a SQL Server JDBC URL (`jdbc:sqlserver://...`) into Skyway connection fields.
 *
 * Supported authority syntax: `host[\instance][:port]` (port defaults to 1433).
 * Supported properties (matched case-insensitively):
 * - `databaseName` (or `database`) → `Database`
 * - `encrypt` → `Options.Encrypt`
 * - `trustServerCertificate` → `Options.TrustServerCertificate`
 * - `loginTimeout` (seconds) → `Options.ConnectionTimeout` (milliseconds)
 * - `applicationName` → `Options.AppName`
 * - `integratedSecurity=true` → throws actionable error
 * - Any other property → logged into `Warnings` and skipped
 *
 * @param url - Raw JDBC URL string
 * @returns Parsed SQL Server connection fields and any warnings
 * @throws Error if the URL is not a valid `jdbc:sqlserver://` URL or uses `integratedSecurity=true`
 */
export function ParseJdbcSqlServerUrl(url: string): ParsedJdbcSqlServerUrl {
  const trimmed = url.trim();
  if (trimmed.slice(0, JDBC_SQLSERVER_PREFIX.length).toLowerCase() !== JDBC_SQLSERVER_PREFIX) {
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.:-]*:\/\/)/.exec(trimmed);
    if (schemeMatch) {
      throw new Error(
        `Unsupported JDBC URL scheme "${schemeMatch[1]}": only ${JDBC_SQLSERVER_PREFIX} URLs are supported.`
      );
    }
    throw new Error(
      `Unsupported JDBC URL: only ${JDBC_SQLSERVER_PREFIX} URLs are supported.`
    );
  }

  const remainder = trimmed.slice(JDBC_SQLSERVER_PREFIX.length);
  const [rawAuthority, ...propertySegments] = remainder.split(';');
  const { server, port, safeAuthority, warning: authorityWarning } = parseAuthority(rawAuthority);
  // Error messages reference only the sanitized authority so embedded or interpolated
  // credentials in JDBC URL properties can never leak into logs.
  const urlContext = `${JDBC_SQLSERVER_PREFIX}${safeAuthority}`;

  let database: string | undefined;
  const options: ParsedJdbcSqlServerOptions = {};
  let hasOptions = false;
  const warnings: string[] = [];
  if (authorityWarning) {
    warnings.push(authorityWarning);
  }

  for (const rawSegment of propertySegments) {
    const segment = rawSegment.trim();
    if (segment === '') {
      continue;
    }

    const eqIdx = segment.indexOf('=');
    if (eqIdx === -1) {
      throw new Error(
        `Invalid SQL Server JDBC URL "${urlContext}": malformed property segment (expected key=value).`
      );
    }

    const rawKey = segment.slice(0, eqIdx).trim();
    if (rawKey === '') {
      throw new Error(
        `Invalid SQL Server JDBC URL "${urlContext}": malformed property segment (missing property name before "=").`
      );
    }

    const rawValue = segment.slice(eqIdx + 1).trim();
    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      throw new Error(
        `Invalid SQL Server JDBC URL "${urlContext}": malformed URL-encoded value for property "${rawKey}".`
      );
    }

    const key = rawKey.toLowerCase();
    switch (key) {
      case 'databasename':
      case 'database': {
        if (value === '') {
          throw new Error(
            `Invalid SQL Server JDBC URL "${urlContext}": property "${rawKey}" cannot be empty.`
          );
        }
        database = value;
        break;
      }
      case 'encrypt': {
        options.Encrypt = parseJdbcBoolean(value, rawKey, urlContext);
        hasOptions = true;
        break;
      }
      case 'trustservercertificate': {
        options.TrustServerCertificate = parseJdbcBoolean(value, rawKey, urlContext);
        hasOptions = true;
        break;
      }
      case 'logintimeout': {
        const seconds = parseJdbcTimeoutSeconds(value, rawKey, urlContext);
        options.ConnectionTimeout = Math.round(seconds * 1000);
        hasOptions = true;
        break;
      }
      case 'applicationname': {
        options.AppName = value;
        hasOptions = true;
        break;
      }
      case 'integratedsecurity': {
        const enabled = parseJdbcBoolean(value, rawKey, urlContext);
        if (enabled) {
          throw new Error(INTEGRATED_SECURITY_ERROR_MESSAGE);
        }
        break;
      }
      default: {
        warnings.push(`Ignoring unrecognised JDBC URL property "${rawKey}"`);
        break;
      }
    }
  }

  const result: ParsedJdbcSqlServerUrl = {
    Server: server,
    Port: port,
    Warnings: warnings,
  };
  if (database !== undefined) {
    result.Database = database;
  }
  if (hasOptions) {
    result.Options = options;
  }
  return result;
}

function sanitizeAuthorityForError(authority: string): string {
  // Redact user:password@ if someone accidentally passed userinfo in the authority.
  return authority.replace(/^([^:@]+):([^@]*)@/, '$1:[REDACTED]@');
}

function parseAuthority(rawAuthority: string): {
  server: string;
  port: number;
  safeAuthority: string;
  warning?: string;
} {
  const authority = rawAuthority.trim();
  const safeAuthority = sanitizeAuthorityForError(authority);
  if (authority === '') {
    throw new Error('Invalid SQL Server JDBC URL: missing server host.');
  }
  if (/[\/\s]/.test(authority)) {
    throw new Error(
      `Invalid SQL Server JDBC URL: malformed authority "${safeAuthority}".`
    );
  }

  // Handle bracketed IPv6 literal, e.g. [::1]:1433
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx <= 1) {
      throw new Error(
        `Invalid SQL Server JDBC URL: malformed IPv6 authority "${safeAuthority}".`
      );
    }
    const ipv6Host = authority.slice(1, closeIdx);
    const tail = authority.slice(closeIdx + 1);
    if (tail === '') {
      return { server: ipv6Host, port: DEFAULT_SQLSERVER_PORT, safeAuthority };
    }
    if (tail.startsWith(':')) {
      return {
        server: ipv6Host,
        port: parsePort(tail.slice(1), safeAuthority),
        safeAuthority,
      };
    }
    throw new Error(
      `Invalid SQL Server JDBC URL: malformed authority "${safeAuthority}".`
    );
  }

  const colonParts = authority.split(':');
  if (colonParts.length > 2) {
    throw new Error(
      `Invalid SQL Server JDBC URL: malformed authority "${safeAuthority}".`
    );
  }

  const hostAndInstance = colonParts[0];
  const hasExplicitPort = colonParts.length === 2;
  const port = hasExplicitPort
    ? parsePort(colonParts[1], safeAuthority)
    : DEFAULT_SQLSERVER_PORT;

  const backslashParts = hostAndInstance.split('\\');
  if (backslashParts.length > 2) {
    throw new Error(
      `Invalid SQL Server JDBC URL: malformed authority "${safeAuthority}".`
    );
  }

  if (backslashParts.length === 2) {
    const [host, instance] = backslashParts;
    if (host === '' || instance === '') {
      throw new Error(
        `Invalid SQL Server JDBC URL: malformed named instance "${safeAuthority}".`
      );
    }
    if (hasExplicitPort) {
      // In Microsoft's SQL Server JDBC driver, an explicit port takes precedence
      // over a named instance. Passing `host\instance` to mssql/tedious would cause
      // mssql to extract `instanceName` and delete `port`, breaking direct-port
      // connections whenever SQL Browser is unavailable.
      return {
        server: host,
        port,
        safeAuthority,
        warning: `JDBC URL specifies both named instance "${instance}" and explicit port ${port}; using port ${port} and ignoring instance name "${instance}" (matching SQL Server JDBC driver precedence).`,
      };
    }
    return { server: `${host}\\${instance}`, port, safeAuthority };
  }

  if (hostAndInstance === '') {
    throw new Error('Invalid SQL Server JDBC URL: missing server host.');
  }

  return { server: hostAndInstance, port, safeAuthority };
}

function parsePort(portStr: string, safeAuthority: string): number {
  if (!/^\d+$/.test(portStr)) {
    throw new Error(
      `Invalid SQL Server JDBC URL (authority "${safeAuthority}"): invalid port "${portStr}".`
    );
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid SQL Server JDBC URL (authority "${safeAuthority}"): port ${portStr} is out of range (1-65535).`
    );
  }
  return port;
}

function parseJdbcBoolean(value: string, key: string, urlContext: string): boolean {
  const lower = value.toLowerCase();
  if (lower === 'true') {
    return true;
  }
  if (lower === 'false') {
    return false;
  }
  throw new Error(
    `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" must be "true" or "false" (got "${value}").`
  );
}

function parseJdbcTimeoutSeconds(value: string, key: string, urlContext: string): number {
  if (!/^\d+(\.\d+)?$/.test(value)) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" must be a non-negative number of seconds (got "${value}").`
    );
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" must be a non-negative number of seconds (got "${value}").`
    );
  }
  return seconds;
}
