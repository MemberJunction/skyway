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

  /** Connection timeout in milliseconds (`loginTimeout` seconds × 1000; omitted when `loginTimeout=0`, which means default timeout in Microsoft's JDBC driver) */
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
 * Error thrown when a JDBC URL does not use the supported `jdbc:sqlserver://` scheme.
 */
export class UnsupportedJdbcUrlSchemeError extends Error {
  /** Detected URL scheme prefix (e.g. `jdbc:postgresql://`), if present */
  readonly Scheme?: string;

  constructor(message: string, scheme?: string) {
    super(message);
    this.name = 'UnsupportedJdbcUrlSchemeError';
    this.Scheme = scheme;
    Object.setPrototypeOf(this, new.target.prototype);
  }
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
 * Supported authority syntax: `[host[\instance][:port]]` (port defaults to 1433;
 * authority may be omitted when `serverName` is supplied as a property).
 * Supported properties (matched case-insensitively):
 * - `serverName` → `Server` host (overrides authority host if both are given)
 * - `portNumber` (or `port`) → `Port` (takes precedence over named instance)
 * - `instanceName` → appended to `Server` as `host\instance` when no explicit port is given
 * - `databaseName` (or `database`) → `Database`
 * - `encrypt` → `Options.Encrypt`
 * - `trustServerCertificate` → `Options.TrustServerCertificate`
 * - `loginTimeout` (seconds) → `Options.ConnectionTimeout` (milliseconds; `0` means default system timeout and leaves `ConnectionTimeout` unset)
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
      throw new UnsupportedJdbcUrlSchemeError(
        `Unsupported JDBC URL scheme "${schemeMatch[1]}": only ${JDBC_SQLSERVER_PREFIX} URLs are supported.`,
        schemeMatch[1]
      );
    }
    throw new UnsupportedJdbcUrlSchemeError(
      `Unsupported JDBC URL: only ${JDBC_SQLSERVER_PREFIX} URLs are supported.`
    );
  }

  const remainder = trimmed.slice(JDBC_SQLSERVER_PREFIX.length);
  const firstSemiIdx = remainder.indexOf(';');
  const rawAuthority = firstSemiIdx === -1 ? remainder : remainder.slice(0, firstSemiIdx);
  const rawProperties = firstSemiIdx === -1 ? '' : remainder.slice(firstSemiIdx + 1);
  const {
    host: authorityHost,
    instance: authorityInstance,
    explicitPort: authorityPort,
    safeAuthority,
  } = parseAuthority(rawAuthority);
  // Error messages reference only the sanitized authority so embedded or interpolated
  // credentials in JDBC URL properties can never leak into logs.
  const urlContext = `${JDBC_SQLSERVER_PREFIX}${safeAuthority}`;

  let host: string | undefined = authorityHost;
  let instance: string | undefined = authorityInstance;
  let explicitPort: number | undefined = authorityPort;
  let database: string | undefined;
  const options: ParsedJdbcSqlServerOptions = {};
  const warnings: string[] = [];

  const parsedProperties = parseJdbcProperties(rawProperties, urlContext);
  for (const { rawKey, value } of parsedProperties) {
    const key = rawKey.toLowerCase();
    switch (key) {
      case 'servername': {
        host = parseServerNameProperty(value, rawKey, urlContext);
        break;
      }
      case 'portnumber':
      case 'port': {
        explicitPort = parsePortProperty(value, rawKey, urlContext);
        break;
      }
      case 'instancename': {
        instance = parseInstanceNameProperty(value, rawKey, urlContext);
        break;
      }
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
        break;
      }
      case 'trustservercertificate': {
        options.TrustServerCertificate = parseJdbcBoolean(value, rawKey, urlContext);
        break;
      }
      case 'logintimeout': {
        const seconds = parseJdbcTimeoutSeconds(value, rawKey, urlContext);
        if (seconds === 0) {
          // In Microsoft's SQL Server JDBC driver, loginTimeout=0 means "use the
          // default system timeout" (not 0 ms, which would cause tedious to fail
          // immediately). Leave ConnectionTimeout unset so the provider's 30 s
          // default applies.
          delete options.ConnectionTimeout;
        } else {
          options.ConnectionTimeout = Math.max(1, Math.round(seconds * 1000));
        }
        break;
      }
      case 'applicationname': {
        options.AppName = value;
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

  if (host === undefined) {
    throw new Error('Invalid SQL Server JDBC URL: missing server host.');
  }

  const port = explicitPort ?? DEFAULT_SQLSERVER_PORT;
  let server = host;
  if (instance !== undefined) {
    if (explicitPort !== undefined) {
      // In Microsoft's SQL Server JDBC driver, an explicit port (whether from `:port`
      // in the authority or `portNumber`/`port` properties) takes precedence over a
      // named instance (whether from `\instance` or `instanceName`). Passing
      // `host\instance` to mssql/tedious would cause mssql to extract `instanceName`
      // and delete `port`, breaking direct-port connections whenever SQL Browser is unavailable.
      warnings.push(
        `JDBC URL specifies both named instance "${instance}" and explicit port ${explicitPort}; using port ${explicitPort} and ignoring instance name "${instance}" (matching SQL Server JDBC driver precedence).`
      );
    } else {
      server = `${host}\\${instance}`;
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
  if (Object.keys(options).length > 0) {
    result.Options = options;
  }
  return result;
}

interface ParsedJdbcProperty {
  rawKey: string;
  value: string;
}

/**
 * Splits and parses semicolon-separated SQL Server JDBC properties, honouring
 * Microsoft JDBC Driver brace-escaped values (`key={val;with;semicolons}` and
 * `}}` for literal `}` inside braces) as well as URL-decoded unbraced values.
 */
function parseJdbcProperties(rawProperties: string, urlContext: string): ParsedJdbcProperty[] {
  const properties: ParsedJdbcProperty[] = [];
  const len = rawProperties.length;
  let i = 0;

  while (i < len) {
    // Skip empty segments and whitespace between properties
    while (i < len && (rawProperties[i] === ';' || /\s/.test(rawProperties[i]))) {
      i++;
    }
    if (i >= len) {
      break;
    }

    // Parse property name up to '=' or ';'
    const keyStart = i;
    while (i < len && rawProperties[i] !== '=' && rawProperties[i] !== ';') {
      i++;
    }
    if (i >= len || rawProperties[i] === ';') {
      throw new Error(
        `Invalid SQL Server JDBC URL "${urlContext}": malformed property segment (expected key=value).`
      );
    }

    const rawKey = rawProperties.slice(keyStart, i).trim();
    if (rawKey === '') {
      throw new Error(
        `Invalid SQL Server JDBC URL "${urlContext}": malformed property segment (missing property name before "=").`
      );
    }

    // Consume '='
    i++;

    // Peek past leading whitespace to detect Microsoft JDBC brace-escaped values `{...}`
    let valueStart = i;
    while (valueStart < len && rawProperties[valueStart] !== ';' && /\s/.test(rawProperties[valueStart])) {
      valueStart++;
    }

    if (valueStart < len && rawProperties[valueStart] === '{') {
      // Brace-escaped literal value (Microsoft JDBC Driver syntax: `{...}`, `}}` -> `}`)
      i = valueStart + 1;
      let value = '';
      let closed = false;

      while (i < len) {
        const ch = rawProperties[i];
        if (ch === '}') {
          if (i + 1 < len && rawProperties[i + 1] === '}') {
            value += '}';
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        }
        value += ch;
        i++;
      }

      if (!closed) {
        throw new Error(
          `Invalid SQL Server JDBC URL "${urlContext}": unclosed "{" in brace-escaped value for property "${rawKey}".`
        );
      }

      // After closing '}', only optional whitespace may appear before ';' or end of string
      while (i < len && rawProperties[i] !== ';' && /\s/.test(rawProperties[i])) {
        i++;
      }
      if (i < len && rawProperties[i] !== ';') {
        throw new Error(
          `Invalid SQL Server JDBC URL "${urlContext}": unexpected characters after closing "}" in brace-escaped value for property "${rawKey}".`
        );
      }
      if (i < len && rawProperties[i] === ';') {
        i++;
      }

      properties.push({ rawKey, value });
      continue;
    }

    // Unbraced property value: read up to next ';' or end of string
    const rawValueStart = i;
    while (i < len && rawProperties[i] !== ';') {
      i++;
    }
    const rawValue = rawProperties.slice(rawValueStart, i).trim();
    if (i < len && rawProperties[i] === ';') {
      i++;
    }

    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      throw new Error(
        `Invalid SQL Server JDBC URL "${urlContext}": malformed URL-encoded value for property "${rawKey}".`
      );
    }

    properties.push({ rawKey, value });
  }

  return properties;
}

function sanitizeAuthorityForError(authority: string): string {
  // Redact embedded userinfo credentials (user:password@host, :password@host,
  // token@host, or passwords containing '@' or ':').
  const lastAt = authority.lastIndexOf('@');
  if (lastAt === -1) {
    return authority;
  }
  const userinfo = authority.slice(0, lastAt);
  const hostPart = authority.slice(lastAt + 1);
  const colonIdx = userinfo.indexOf(':');
  if (colonIdx !== -1) {
    return `${userinfo.slice(0, colonIdx)}:[REDACTED]@${hostPart}`;
  }
  return `[REDACTED]@${hostPart}`;
}

interface ParsedAuthority {
  host?: string;
  instance?: string;
  explicitPort?: number;
  safeAuthority: string;
}

function parseAuthority(rawAuthority: string): ParsedAuthority {
  const authority = rawAuthority.trim();
  const safeAuthority = sanitizeAuthorityForError(authority);
  if (authority === '') {
    return { safeAuthority };
  }
  if (authority.includes('@')) {
    throw new Error(
      `Invalid SQL Server JDBC URL (authority "${safeAuthority}"): embedded credentials ("user:password@host") are not supported in SQL Server JDBC URLs — specify \`user\` and \`password\` in the \`[environments.<name>]\` block instead.`
    );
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
    if (ipv6Host.includes('[') || ipv6Host.includes('\\')) {
      throw new Error(
        `Invalid SQL Server JDBC URL: malformed IPv6 authority "${safeAuthority}".`
      );
    }
    const tail = authority.slice(closeIdx + 1);
    if (tail === '') {
      return { host: ipv6Host, safeAuthority };
    }
    if (tail.startsWith(':')) {
      return {
        host: ipv6Host,
        explicitPort: parsePort(tail.slice(1), safeAuthority),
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
  const explicitPort =
    colonParts.length === 2 ? parsePort(colonParts[1], safeAuthority) : undefined;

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
    return { host, instance, explicitPort, safeAuthority };
  }

  if (hostAndInstance === '') {
    throw new Error('Invalid SQL Server JDBC URL: missing server host.');
  }

  return { host: hostAndInstance, explicitPort, safeAuthority };
}

function parseServerNameProperty(value: string, key: string, urlContext: string): string {
  if (value === '') {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" cannot be empty.`
    );
  }
  if (value.includes('@')) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" cannot contain embedded credentials ("user:password@host") — specify \`user\` and \`password\` in the \`[environments.<name>]\` block instead.`
    );
  }
  if (value.includes('\\')) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" cannot contain "\\" — specify a named instance via \`host\\instance\` in the URL authority or the \`instanceName\` property instead.`
    );
  }
  if (/[\/\s]/.test(value)) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" contains an invalid server host.`
    );
  }
  if (value.startsWith('[')) {
    if (!value.endsWith(']') || value.length <= 2) {
      throw new Error(
        `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" contains a malformed IPv6 address.`
      );
    }
    const ipv6Host = value.slice(1, -1);
    if (!ipv6Host.includes(':') || !/^[0-9a-fA-F:.]+(%[a-zA-Z0-9._-]+)?$/.test(ipv6Host)) {
      throw new Error(
        `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" contains a malformed IPv6 address.`
      );
    }
    return ipv6Host;
  }
  if (value.includes('[') || value.includes(']')) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" contains a malformed IPv6 address.`
    );
  }
  const colonParts = value.split(':');
  if (colonParts.length === 2) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" cannot include ":port" — specify the port via \`host:port\` in the URL authority or the \`portNumber\` property instead.`
    );
  }
  if (colonParts.length > 2 && !/^[0-9a-fA-F:.]+(%[a-zA-Z0-9._-]+)?$/.test(value)) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" contains an invalid server host.`
    );
  }
  return value;
}

function parsePortProperty(value: string, key: string, urlContext: string): number {
  if (value === '') {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" cannot be empty.`
    );
  }
  if (!/^\d+$/.test(value)) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" must be a valid TCP port (1-65535).`
    );
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" port ${value} is out of range (1-65535).`
    );
  }
  return port;
}

function parseInstanceNameProperty(value: string, key: string, urlContext: string): string {
  if (value === '') {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" cannot be empty.`
    );
  }
  if (/[\\\/:@\s]/.test(value)) {
    throw new Error(
      `Invalid SQL Server JDBC URL "${urlContext}": property "${key}" contains an invalid instance name.`
    );
  }
  return value;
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
