import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  Skyway,
  DatabaseProvider,
  DatabaseConfig,
  ProviderTransaction,
  HistoryTableProvider,
  HistoryInsertParams,
  HistoryRecord,
  CleanOperation,
  SplitOnGO,
  SQLBatch,
} from '@memberjunction/skyway-core';
import { LoadConfig, interpolateEnvVars } from '../config-loader';
import { INTEGRATED_SECURITY_ERROR_MESSAGE } from '../jdbc-url';

describe('config-loader (TOML, flyway.toml, discovery, and env-var interpolation)', () => {
  let tmpDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  function setEnv(key: string, value: string | undefined): void {
    if (!(key in savedEnv)) {
      savedEnv[key] = process.env[key];
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-cfg-test-'));
    // Clear Skyway/DB env vars so host environment never leaks into tests
    for (const key of [
      'SKYWAY_DIALECT',
      'SKYWAY_SERVER',
      'SKYWAY_PORT',
      'SKYWAY_DATABASE',
      'SKYWAY_USER',
      'SKYWAY_PASSWORD',
      'SKYWAY_SCHEMA',
      'DB_HOST',
      'DB_PORT',
      'DB_DATABASE',
      'DB_USER',
      'DB_PASSWORD',
    ]) {
      setEnv(key, undefined);
    }
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
      delete savedEnv[key];
    }
    vi.restoreAllMocks();
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function writeFile(relPath: string, content: string): string {
    const full = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
    return full;
  }

  describe('auto-discovery order', () => {
    const jsonCfg = (dbName: string) =>
      JSON.stringify({
        Database: { Server: 'localhost', Database: dbName, User: 'sa', Password: 'pw' },
      });

    const skywayTomlCfg = (dbName: string) => `
[Database]
Server = "localhost"
Database = "${dbName}"
User = "sa"
Password = "pw"
`;

    const flywayTomlCfg = (dbName: string) => `
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=${dbName}"
user = "sa"
password = "pw"
`;

    const jsCfg = (dbName: string) =>
      `module.exports = { Database: { Server: 'localhost', Database: '${dbName}', User: 'sa', Password: 'pw' } };`;

    it('discovers skyway.toml when no JSON config exists', () => {
      writeFile('skyway.toml', skywayTomlCfg('from_skyway_toml'));
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Database).toBe('from_skyway_toml');
    });

    it('skyway.json wins over skyway.toml', () => {
      writeFile('skyway.json', jsonCfg('from_skyway_json'));
      writeFile('skyway.toml', skywayTomlCfg('from_skyway_toml'));
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Database).toBe('from_skyway_json');
    });

    it('skyway.config.json wins over skyway.toml', () => {
      writeFile('skyway.config.json', jsonCfg('from_config_json'));
      writeFile('skyway.toml', skywayTomlCfg('from_skyway_toml'));
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Database).toBe('from_config_json');
    });

    it('skyway.toml wins over flyway.toml', () => {
      writeFile('skyway.toml', skywayTomlCfg('from_skyway_toml'));
      writeFile('flyway.toml', flywayTomlCfg('from_flyway_toml'));
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Database).toBe('from_skyway_toml');
    });

    it('discovers flyway.toml when no Skyway-native JSON/TOML exists and beats skyway.config.js', () => {
      writeFile('flyway.toml', flywayTomlCfg('from_flyway_toml'));
      writeFile('skyway.config.js', jsCfg('from_config_js'));
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Database).toBe('from_flyway_toml');
    });

    it('--config flyway.toml overrides skyway.json and routes through Flyway translator', () => {
      writeFile('skyway.json', jsonCfg('from_skyway_json'));
      writeFile('flyway.toml', flywayTomlCfg('from_explicit_flyway'));
      const cfg = LoadConfig({ Config: 'flyway.toml' }, tmpDir);
      expect(cfg.Database?.Database).toBe('from_explicit_flyway');
    });

    it('--config custom/skyway.toml loads explicit TOML path', () => {
      writeFile('nested/skyway.toml', skywayTomlCfg('from_nested_toml'));
      const cfg = LoadConfig({ Config: 'nested/skyway.toml' }, tmpDir);
      expect(cfg.Database?.Database).toBe('from_nested_toml');
    });
  });

  describe('skyway.toml round-trip and filename-based shape detection', () => {
    it('skyway.toml produces the exact same SkywayConfig as an equivalent skyway.json', () => {
      const jsonDir = path.join(tmpDir, 'json');
      const tomlDir = path.join(tmpDir, 'toml');
      fs.mkdirSync(jsonDir, { recursive: true });
      fs.mkdirSync(tomlDir, { recursive: true });

      fs.writeFileSync(
        path.join(jsonDir, 'skyway.json'),
        JSON.stringify({
          database: {
            server: 'db.local',
            port: 1435,
            database: 'app_db',
            user: 'sa',
            password: 'secret',
            options: {
              encrypt: true,
              trustServerCertificate: false,
              connectionTimeout: 45000,
              requestTimeout: 120000,
              lockTimeout: 5000,
            },
          },
          migrations: {
            locations: ['./migrations', './extra'],
            defaultSchema: '__mj',
            historyTable: 'custom_history',
            baselineVersion: '20260101',
            baselineOnMigrate: true,
            outOfOrder: true,
          },
          placeholders: {
            'flyway:defaultSchema': '__mj',
            customKey: 'customVal',
          },
          transactionMode: 'per-migration',
          dryRun: true,
          verbose: true,
        })
      );

      fs.writeFileSync(
        path.join(tomlDir, 'skyway.toml'),
        `
transactionMode = "per-migration"
dryRun = true
verbose = true

[database]
server = "db.local"
port = 1435
database = "app_db"
user = "sa"
password = "secret"

[database.options]
encrypt = true
trustServerCertificate = false
connectionTimeout = 45000
requestTimeout = 120000
lockTimeout = 5000

[migrations]
locations = ["./migrations", "./extra"]
defaultSchema = "__mj"
historyTable = "custom_history"
baselineVersion = "20260101"
baselineOnMigrate = true
outOfOrder = true

[placeholders]
"flyway:defaultSchema" = "__mj"
customKey = "customVal"
`
      );

      const fromJson = LoadConfig({}, jsonDir);
      const fromToml = LoadConfig({}, tomlDir);

      expect(fromToml.Database).toEqual(fromJson.Database);
      expect(fromToml.Migrations).toEqual(fromJson.Migrations);
      expect(fromToml.Placeholders).toEqual(fromJson.Placeholders);
      expect(fromToml.TransactionMode).toBe(fromJson.TransactionMode);
      expect(fromToml.DryRun).toBe(fromJson.DryRun);
      expect(fromToml.Verbose).toBe(fromJson.Verbose);
      expect(fromToml.Provider?.Config).toEqual(fromJson.Provider?.Config);
    });

    it('surfaces smol-toml parser errors with the originating filename', () => {
      writeFile('flyway.toml', '[environments.default\nurl = "unterminated\n');
      expect(() => LoadConfig({}, tmpDir)).toThrow(/flyway\.toml/);
    });

    it('treats skyway.toml with [environments.default] as Skyway-shape and errors naming the file', () => {
      writeFile(
        'skyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=app"
user = "sa"
password = "secret"
`
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(/skyway\.toml/);
    });

    it('flyway.toml without any [environments.*] block produces clear error', () => {
      writeFile(
        'flyway.toml',
        `
[flyway]
defaultSchema = "dbo"
`
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(
        'flyway.toml has no `[environments.*]` block; expected at least `[environments.default]`'
      );
    });
  });

  describe('${ENV_VAR} interpolation across all config formats', () => {
    it('interpolates TOML password from env var in flyway.toml', () => {
      setEnv('DB_PASSWORD', 'secret-from-env');
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=app"
user = "sa"
password = "\${DB_PASSWORD}"
`
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Password).toBe('secret-from-env');
    });

    it('interpolates JSON password from env var in skyway.json (README example regression)', () => {
      setEnv('SQL_PASSWORD', 'json-secret');
      writeFile(
        'skyway.json',
        JSON.stringify({
          Database: {
            Server: 'localhost',
            Port: 1433,
            Database: 'my_app',
            User: 'sa',
            Password: '${SQL_PASSWORD}',
          },
        })
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Password).toBe('json-secret');
    });

    it('interpolates string values in JS/CJS config files', () => {
      setEnv('JS_DB_PASS', 'js-secret');
      writeFile(
        'skyway.config.cjs',
        `module.exports = { Database: { Server: 'localhost', Database: 'app', User: 'sa', Password: '\${JS_DB_PASS}' } };`
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Password).toBe('js-secret');
    });

    it('interpolates nested object strings in skyway.toml', () => {
      setEnv('SCHEMA', 'custom_schema');
      writeFile(
        'skyway.toml',
        `
[Database]
Server = "localhost"
Database = "app"
User = "sa"
Password = "pw"

[Migrations]
DefaultSchema = "\${SCHEMA}"
BaselineOnMigrate = true
`
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Migrations.DefaultSchema).toBe('custom_schema');
      expect(cfg.Migrations.BaselineOnMigrate).toBe(true);
    });

    it('hard-errors naming the missing variable when referenced env var is undefined', () => {
      setEnv('UNDEFINED_VAR', undefined);
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=app"
user = "sa"
password = "\${UNDEFINED_VAR}"
`
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(/UNDEFINED_VAR/);
    });

    it('hard-errors in JSON when referenced env var is undefined', () => {
      setEnv('MISSING_JSON_VAR', undefined);
      writeFile(
        'skyway.json',
        JSON.stringify({
          Database: {
            Server: 'localhost',
            Database: 'app',
            User: 'sa',
            Password: '${MISSING_JSON_VAR}',
          },
        })
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(/MISSING_JSON_VAR/);
    });

    it('does not fail on undefined env var inside an inactive flyway.toml environment block', () => {
      setEnv('DEV_PASS', 'dev-secret');
      setEnv('PROD_PASS', undefined);
      writeFile(
        'flyway.toml',
        `
[flyway]
environment = "dev"

[environments.dev]
url = "jdbc:sqlserver://localhost:1433;databaseName=dev_db"
user = "sa"
password = "\${DEV_PASS}"

[environments.prod]
url = "jdbc:sqlserver://prod.internal:1433;databaseName=prod_db"
user = "sa"
password = "\${PROD_PASS}"
`
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Database).toBe('dev_db');
      expect(cfg.Database?.Password).toBe('dev-secret');
    });

    it('preserves non-string values, keys, and strings without ${...} patterns', () => {
      const input = {
        '${NOT_A_KEY}': 'build $99 reports',
        flag: true,
        count: 42,
        list: ['plain', '${MY_VAL}'],
      };
      const output = interpolateEnvVars(input, { MY_VAL: 'resolved' });
      expect(output).toEqual({
        '${NOT_A_KEY}': 'build $99 reports',
        flag: true,
        count: 42,
        list: ['plain', 'resolved'],
      });
    });

    it('passes ConnectionTimeout from flyway.toml loginTimeout through to LoadConfig output', () => {
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=app;encrypt=true;trustServerCertificate=false;loginTimeout=30"
user = "sa"
password = "pw"
`
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Options?.Encrypt).toBe(true);
      expect(cfg.Database?.Options?.TrustServerCertificate).toBe(false);
      expect(cfg.Database?.Options?.ConnectionTimeout).toBe(30000);
    });

    it('leaves ConnectionTimeout undefined in LoadConfig when flyway.toml sets loginTimeout=0', () => {
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=app;loginTimeout=0"
user = "sa"
password = "pw"
`
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Options?.ConnectionTimeout).toBeUndefined();
      expect(cfg.Provider?.Config.Options?.ConnectionTimeout).toBeUndefined();
    });

    it('supports Flyway ${env.VAR} resolver syntax in flyway.toml', () => {
      setEnv('DBH', 'db.internal');
      setEnv('DBN', 'flyway_app');
      setEnv('DBP', 'env-prefixed-secret');
      setEnv('PROD_ONLY', undefined);
      writeFile(
        'flyway.toml',
        `
[flyway]
environment = "dev"

[environments.dev]
url = "jdbc:sqlserver://\${env.DBH}:14330;databaseName=\${env.DBN}"
user = "sa"
password = "\${env.DBP}"

[environments.prod]
url = "jdbc:sqlserver://prod.internal:1433;databaseName=prod"
user = "sa"
password = "\${env.PROD_ONLY}"
`
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Server).toBe('db.internal');
      expect(cfg.Database?.Port).toBe(14330);
      expect(cfg.Database?.Database).toBe('flyway_app');
      expect(cfg.Database?.Password).toBe('env-prefixed-secret');
    });

    it('fails fast naming the variable when ${env.VAR} is undefined in flyway.toml', () => {
      setEnv('MISSING_FLYWAY_ENV', undefined);
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=app"
user = "sa"
password = "\${env.MISSING_FLYWAY_ENV}"
`
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(/MISSING_FLYWAY_ENV/);
    });

    it('does not leak an interpolated JDBC password when URL parsing fails', () => {
      setEnv('JDBC_EMBEDDED_SECRET', 'NEVER_PRINT_THIS_SECRET');
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://h;databaseName=a;user=sa;password=\${JDBC_EMBEDDED_SECRET};encrypt=strict"
user = "sa"
password = "pw"
`
      );
      let caught = '';
      try {
        LoadConfig({}, tmpDir);
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      expect(caught).toContain('encrypt');
      expect(caught).not.toContain('NEVER_PRINT_THIS_SECRET');
    });

    it('defaults flyway.toml without encrypt/trustServerCertificate to Encrypt=true and TrustServerCertificate=false', () => {
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://prod.internal;databaseName=app"
user = "sa"
password = "pw"
`
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Options?.Encrypt).toBe(true);
      expect(cfg.Database?.Options?.TrustServerCertificate).toBe(false);

      // CLI --trust-server-certificate still overrides the JDBC default
      const overridden = LoadConfig({ TrustServerCertificate: true }, tmpDir);
      expect(overridden.Database?.Options?.Encrypt).toBe(true);
      expect(overridden.Database?.Options?.TrustServerCertificate).toBe(true);
    });
  });

  describe('strict config validation and unambiguous type coercion (JSON and skyway.toml)', () => {
    it('coerces interpolated Port = "${MYPORT}" to a number in skyway.json and skyway.toml', () => {
      setEnv('MYPORT', '14330');

      const jsonDir = path.join(tmpDir, 'json-port-env');
      fs.mkdirSync(jsonDir, { recursive: true });
      fs.writeFileSync(
        path.join(jsonDir, 'skyway.json'),
        JSON.stringify({
          Database: {
            Server: 'localhost',
            Port: '${MYPORT}',
            Database: 'app',
            User: 'sa',
            Password: 'pw',
          },
        })
      );
      const fromJson = LoadConfig({}, jsonDir);
      expect(fromJson.Database?.Port).toBe(14330);

      const tomlDir = path.join(tmpDir, 'toml-port-env');
      fs.mkdirSync(tomlDir, { recursive: true });
      fs.writeFileSync(
        path.join(tomlDir, 'skyway.toml'),
        `
[Database]
Server = "localhost"
Port = "\${MYPORT}"
Database = "app"
User = "sa"
Password = "pw"
`
      );
      const fromToml = LoadConfig({}, tomlDir);
      expect(fromToml.Database?.Port).toBe(14330);
    });

    it('coerces string Port with postgresql dialect in skyway.json and skyway.toml', () => {
      const jsonDir = path.join(tmpDir, 'pg-json');
      fs.mkdirSync(jsonDir, { recursive: true });
      fs.writeFileSync(
        path.join(jsonDir, 'skyway.json'),
        JSON.stringify({
          Database: {
            Dialect: 'postgresql',
            Server: 'pg.local',
            Port: '6432',
            Database: 'app',
            User: 'postgres',
            Password: 'pw',
          },
        })
      );
      const fromJson = LoadConfig({}, jsonDir);
      expect(fromJson.Database?.Dialect).toBe('postgresql');
      expect(fromJson.Database?.Port).toBe(6432);
      expect(fromJson.Provider?.Config.Port).toBe(6432);

      const tomlDir = path.join(tmpDir, 'pg-toml');
      fs.mkdirSync(tomlDir, { recursive: true });
      fs.writeFileSync(
        path.join(tomlDir, 'skyway.toml'),
        `
[Database]
Dialect = "postgresql"
Server = "pg.local"
Port = "6432"
Database = "app"
User = "postgres"
Password = "pw"
`
      );
      const fromToml = LoadConfig({}, tomlDir);
      expect(fromToml.Database?.Dialect).toBe('postgresql');
      expect(fromToml.Database?.Port).toBe(6432);
      expect(fromToml.Provider?.Config.Port).toBe(6432);
    });

    it('coerces numeric BaselineVersion to string in skyway.json and skyway.toml', () => {
      const jsonDir = path.join(tmpDir, 'bv-json');
      fs.mkdirSync(jsonDir, { recursive: true });
      fs.writeFileSync(
        path.join(jsonDir, 'skyway.json'),
        JSON.stringify({
          Database: { Server: 'localhost', Database: 'app', User: 'sa', Password: 'pw' },
          Migrations: { BaselineVersion: 202601010000 },
        })
      );
      expect(LoadConfig({}, jsonDir).Migrations.BaselineVersion).toBe('202601010000');

      const tomlDir = path.join(tmpDir, 'bv-toml');
      fs.mkdirSync(tomlDir, { recursive: true });
      fs.writeFileSync(
        path.join(tomlDir, 'skyway.toml'),
        `
[Database]
Server = "localhost"
Database = "app"
User = "sa"
Password = "pw"

[Migrations]
BaselineVersion = 202601010000
`
      );
      expect(LoadConfig({}, tomlDir).Migrations.BaselineVersion).toBe('202601010000');
    });

    it('coerces unambiguous string booleans and numeric timeout strings', () => {
      setEnv('FLAG_TRUE', 'true');
      setEnv('FLAG_FALSE', 'false');
      setEnv('TIMEOUT_MS', '45000');
      writeFile(
        'skyway.json',
        JSON.stringify({
          Database: {
            Server: 'localhost',
            Database: 'app',
            User: 'sa',
            Password: 'pw',
            Options: {
              Encrypt: '${FLAG_TRUE}',
              TrustServerCertificate: '${FLAG_FALSE}',
              RequestTimeout: '${TIMEOUT_MS}',
              ConnectionTimeout: '15000',
              LockTimeout: '5000',
            },
          },
          Migrations: {
            BaselineOnMigrate: 'true',
            OutOfOrder: 'false',
          },
          DryRun: 'true',
          Verbose: 'false',
        })
      );
      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Options?.Encrypt).toBe(true);
      expect(cfg.Database?.Options?.TrustServerCertificate).toBe(false);
      expect(cfg.Database?.Options?.RequestTimeout).toBe(45000);
      expect(cfg.Database?.Options?.ConnectionTimeout).toBe(15000);
      expect(cfg.Database?.Options?.LockTimeout).toBe(5000);
      expect(cfg.Migrations.BaselineOnMigrate).toBe(true);
      expect(cfg.Migrations.OutOfOrder).toBe(false);
      expect(cfg.DryRun).toBe(true);
      expect(cfg.Verbose).toBe(false);
    });

    it('throws naming key and file on invalid Encrypt value in skyway.json and skyway.toml (no silent downgrade)', () => {
      const jsonDir = path.join(tmpDir, 'bad-enc-json');
      fs.mkdirSync(jsonDir, { recursive: true });
      fs.writeFileSync(
        path.join(jsonDir, 'skyway.json'),
        JSON.stringify({
          Database: {
            Server: 'localhost',
            Database: 'app',
            User: 'sa',
            Password: 'pw',
            Options: { Encrypt: 'strict', TrustServerCertificate: 'false' },
          },
        })
      );
      expect(() => LoadConfig({}, jsonDir)).toThrow(/Encrypt.*skyway\.json|skyway\.json.*Encrypt/i);

      const tomlDir = path.join(tmpDir, 'bad-enc-toml');
      fs.mkdirSync(tomlDir, { recursive: true });
      fs.writeFileSync(
        path.join(tomlDir, 'skyway.toml'),
        `
[Database]
Server = "localhost"
Database = "app"
User = "sa"
Password = "pw"

[Database.Options]
Encrypt = "strict"
TrustServerCertificate = "false"
`
      );
      expect(() => LoadConfig({}, tomlDir)).toThrow(/Encrypt.*skyway\.toml|skyway\.toml.*Encrypt/i);
    });

    it('throws naming key and file on string Locations in skyway.json and skyway.toml (no silent default fallback)', () => {
      const jsonDir = path.join(tmpDir, 'bad-loc-json');
      fs.mkdirSync(jsonDir, { recursive: true });
      fs.writeFileSync(
        path.join(jsonDir, 'skyway.json'),
        JSON.stringify({
          Database: { Server: 'localhost', Database: 'app', User: 'sa', Password: 'pw' },
          Migrations: { Locations: './db/migrations' },
        })
      );
      expect(() => LoadConfig({}, jsonDir)).toThrow(/Locations.*skyway\.json|skyway\.json.*Locations/i);

      const tomlDir = path.join(tmpDir, 'bad-loc-toml');
      fs.mkdirSync(tomlDir, { recursive: true });
      fs.writeFileSync(
        path.join(tomlDir, 'skyway.toml'),
        `
[Database]
Server = "localhost"
Database = "app"
User = "sa"
Password = "pw"

[Migrations]
Locations = "./db/migrations"
`
      );
      expect(() => LoadConfig({}, tomlDir)).toThrow(/Locations.*skyway\.toml|skyway\.toml.*Locations/i);
    });

    it('throws naming key and file on non-numeric Port or invalid Dialect/TransactionMode', () => {
      writeFile(
        'skyway.json',
        JSON.stringify({
          Database: { Server: 'localhost', Port: 'not-a-port', Database: 'app', User: 'sa', Password: 'pw' },
        })
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(/Port.*skyway\.json|skyway\.json.*Port/i);

      writeFile(
        'skyway.json',
        JSON.stringify({
          Database: { Dialect: 'mysql', Server: 'localhost', Database: 'app', User: 'sa', Password: 'pw' },
        })
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(/Dialect.*skyway\.json|skyway\.json.*Dialect/i);

      writeFile(
        'skyway.json',
        JSON.stringify({
          Database: { Server: 'localhost', Database: 'app', User: 'sa', Password: 'pw' },
          TransactionMode: 'invalid-mode',
        })
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(/TransactionMode.*skyway\.json|skyway\.json.*TransactionMode/i);
    });

    it('rejects unrecognised dialects consistently across --dialect CLI flag and SKYWAY_DIALECT env var', () => {
      writeFile(
        'skyway.json',
        JSON.stringify({
          Database: { Server: 'localhost', Database: 'app', User: 'sa', Password: 'pw' },
        })
      );

      expect(() => LoadConfig({ Dialect: 'mssql' }, tmpDir)).toThrow(/mssql/i);

      setEnv('SKYWAY_DIALECT', 'mssql');
      expect(() => LoadConfig({}, tmpDir)).toThrow(/mssql/i);

      // Empty SKYWAY_DIALECT falls through to config/default
      setEnv('SKYWAY_DIALECT', '');
      const fallbackCfg = LoadConfig({}, tmpDir);
      expect(fallbackCfg.Database?.Dialect).toBe('sqlserver');

      setEnv('SKYWAY_DIALECT', 'postgresql');
      const pgCfg = LoadConfig({}, tmpDir);
      expect(pgCfg.Database?.Dialect).toBe('postgresql');
      expect(pgCfg.Database?.Port).toBe(5432);
    });

    it('treats null fields in skyway.json as unset so env vars, CLI flags, and defaults apply', () => {
      setEnv('SKYWAY_PASSWORD', 'env-password-rescue');
      writeFile(
        'skyway.json',
        JSON.stringify({
          Database: {
            Dialect: null,
            Server: null,
            Port: null,
            Database: 'app_db',
            User: 'sa',
            Password: null,
            Options: null,
          },
          Migrations: {
            Locations: null,
            DefaultSchema: null,
            HistoryTable: null,
            BaselineVersion: null,
            BaselineOnMigrate: null,
            OutOfOrder: null,
          },
          Placeholders: null,
          TransactionMode: null,
          DryRun: null,
          Verbose: null,
        })
      );

      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Dialect).toBe('sqlserver');
      expect(cfg.Database?.Server).toBe('localhost');
      expect(cfg.Database?.Port).toBe(1433);
      expect(cfg.Database?.Database).toBe('app_db');
      expect(cfg.Database?.User).toBe('sa');
      expect(cfg.Database?.Password).toBe('env-password-rescue');
      expect(cfg.Database?.Options?.TrustServerCertificate).toBe(true);
      expect(cfg.Database?.Options?.Encrypt).toBe(false);
      expect(cfg.Database?.Options?.RequestTimeout).toBe(300_000);
      expect(cfg.Migrations.Locations).toEqual(['./migrations']);
      expect(cfg.Migrations.DefaultSchema).toBe('dbo');
      expect(cfg.Migrations.HistoryTable).toBe('flyway_schema_history');
      expect(cfg.Migrations.BaselineVersion).toBe('1');
      expect(cfg.Migrations.BaselineOnMigrate).toBe(false);
      expect(cfg.Migrations.OutOfOrder).toBe(false);
      expect(cfg.Placeholders).toEqual({});
      expect(cfg.TransactionMode).toBe('per-run');
      expect(cfg.DryRun).toBe(false);
      expect(cfg.Verbose).toBe(false);
    });

    it('treats null top-level sections and nested option/placeholder nulls in JSON/JS configs as absent', () => {
      setEnv('SKYWAY_DATABASE', 'env_db');
      setEnv('SKYWAY_USER', 'env_user');
      setEnv('SKYWAY_PASSWORD', 'env_pw');
      writeFile(
        'skyway.config.cjs',
        `module.exports = {
          Database: {
            Server: 'db.local',
            Port: null,
            Database: null,
            User: null,
            Password: null,
            Options: {
              Encrypt: null,
              TrustServerCertificate: null,
              EnableArithAbort: null,
              RequestTimeout: null,
              LockTimeout: null,
              ConnectionTimeout: null,
              SSL: null,
            },
          },
          Migrations: null,
          Placeholders: {
            kept: 'yes',
            skippedNull: null,
            skippedUndefined: undefined,
          },
        };`
      );

      const cfg = LoadConfig({}, tmpDir);
      expect(cfg.Database?.Server).toBe('db.local');
      expect(cfg.Database?.Port).toBe(1433);
      expect(cfg.Database?.Database).toBe('env_db');
      expect(cfg.Database?.User).toBe('env_user');
      expect(cfg.Database?.Password).toBe('env_pw');
      expect(cfg.Database?.Options?.Encrypt).toBe(false);
      expect(cfg.Database?.Options?.TrustServerCertificate).toBe(true);
      expect(cfg.Migrations.Locations).toEqual(['./migrations']);
      expect(cfg.Migrations.DefaultSchema).toBe('dbo');
      expect(cfg.Placeholders).toEqual({ kept: 'yes' });
    });

    it('reports missing password (not invalid type) when Database.Password is null and no env/CLI password is set', () => {
      writeFile(
        'skyway.json',
        JSON.stringify({
          Database: {
            Server: 'localhost',
            Database: 'app_db',
            User: 'sa',
            Password: null,
          },
        })
      );

      expect(() => LoadConfig({}, tmpDir)).toThrow(/Database password is required/i);
    });
  });

  describe('end-to-end flyway.toml fixture execution (in-memory provider)', () => {
    class RecordingHistoryProvider implements HistoryTableProvider {
      records: HistoryRecord[] = [];
      exists = false;

      async EnsureExists(): Promise<void> {
        this.exists = true;
      }
      async Exists(): Promise<boolean> {
        return this.exists;
      }
      async GetAllRecords(): Promise<HistoryRecord[]> {
        return [...this.records];
      }
      async GetNextRank(): Promise<number> {
        let max = -1;
        for (const r of this.records) if (r.InstalledRank > max) max = r.InstalledRank;
        return max + 1;
      }
      async InsertRecord(_s: string, _t: string, p: HistoryInsertParams): Promise<void> {
        const recordType: HistoryRecord['Type'] =
          p.Type === 'SQL_BASELINE' || p.Type === 'BASELINE' || p.Type === 'SCHEMA'
            ? p.Type
            : 'SQL';
        this.records.push({ ...p, Type: recordType, InstalledOn: new Date() });
      }
      async DeleteRecord(_s: string, _t: string, rank: number): Promise<void> {
        this.records = this.records.filter((r) => r.InstalledRank !== rank);
      }
      async UpdateChecksum(_s: string, _t: string, rank: number, c: number): Promise<void> {
        const r = this.records.find((x) => x.InstalledRank === rank);
        if (r) r.Checksum = c;
      }
    }

    class RecordingProvider implements DatabaseProvider {
      readonly Dialect = 'sqlserver' as const;
      readonly DefaultSchema = 'dbo';
      readonly DefaultPort = 1433;
      readonly Config: DatabaseConfig;
      readonly History = new RecordingHistoryProvider();
      readonly ExecutedSql: string[] = [];
      IsConnected = false;

      constructor(config: DatabaseConfig) {
        this.Config = config;
      }
      async Connect(): Promise<void> {
        this.IsConnected = true;
      }
      async Disconnect(): Promise<void> {
        this.IsConnected = false;
      }
      async DatabaseExists(): Promise<boolean> {
        return true;
      }
      async CreateDatabase(): Promise<void> {}
      async DropDatabase(): Promise<void> {}
      async BeginTransaction(): Promise<ProviderTransaction> {
        const executed = this.ExecutedSql;
        return {
          async Execute(sqlText: string): Promise<void> {
            executed.push(sqlText);
          },
          async Query<T>(): Promise<T[]> {
            return [];
          },
          async Commit(): Promise<void> {},
          async Rollback(): Promise<void> {},
        };
      }
      async Execute(sqlText: string): Promise<void> {
        this.ExecutedSql.push(sqlText);
      }
      async Query<T>(): Promise<T[]> {
        return [];
      }
      SplitScript(script: string): SQLBatch[] {
        return SplitOnGO(script);
      }
      async GetCleanOperations(): Promise<CleanOperation[]> {
        return [];
      }
      async DropSchema(): Promise<void> {}
    }

    it('loads the flyway.toml fixture and substitutes both unprefixed and built-in placeholders', async () => {
      setEnv('DB_PASSWORD', 'fixture-secret');
      const fixtureDir = path.resolve(__dirname, 'fixtures', 'flyway-toml');
      const loaded = LoadConfig({}, fixtureDir);

      expect(loaded.Database?.Server).toBe('localhost');
      expect(loaded.Database?.Port).toBe(1433);
      expect(loaded.Database?.Database).toBe('skyway_fixture');
      expect(loaded.Database?.Password).toBe('fixture-secret');
      expect(loaded.Database?.Options?.ConnectionTimeout).toBe(30000);
      expect(loaded.Migrations.Locations).toEqual(['./migrations']);
      expect(loaded.Migrations.BaselineOnMigrate).toBe(true);
      expect(loaded.Migrations.BaselineVersion).toBe('000');
      expect(loaded.Placeholders).toEqual({
        defaultSchema: 'dbo',
        myKey: 'skyway_dropin',
      });

      const resolvedLocations = loaded.Migrations.Locations.map((loc) =>
        path.resolve(fixtureDir, loc)
      );
      const provider = new RecordingProvider(loaded.Database!);
      const skyway = new Skyway({
        ...loaded,
        Provider: provider,
        Migrations: {
          ...loaded.Migrations,
          Locations: resolvedLocations,
        },
      });

      const result = await skyway.Migrate();
      expect(result.Success).toBe(true);
      expect(result.MigrationsApplied).toBe(4);
      expect(result.CurrentVersion).toBe('002');

      const allSql = provider.ExecutedSql.join('\n');
      expect(allSql).toContain('CREATE TABLE [dbo].[app_meta]');
      expect(allSql).toContain("VALUES (N'source', N'skyway_dropin')");
      expect(allSql).toContain("DEFAULT N'dbo'");
      expect(allSql).toContain("VALUES (N'skyway_dropin')");
      expect(allSql).toContain('CREATE OR ALTER VIEW [dbo].[vw_widget_summary]');
      expect(allSql).not.toContain('${defaultSchema}');
      expect(allSql).not.toContain('${myKey}');
      expect(allSql).not.toContain('${flyway:defaultSchema}');

      const migrationRows = provider.History.records.filter((r) => r.Type !== 'SCHEMA');
      expect(migrationRows.map((r) => r.Version)).toEqual(['000', '001', '002', null]);
      expect(migrationRows.map((r) => r.Type)).toEqual(['SQL_BASELINE', 'SQL', 'SQL', 'SQL']);
      expect(migrationRows.every((r) => r.Success)).toBe(true);
    });

    it('rejects integratedSecurity=true in flyway.toml with the design-D2 message verbatim', () => {
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=app;integratedSecurity=true"
`
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(INTEGRATED_SECURITY_ERROR_MESSAGE);
    });

    it('rejects classpath: location prefix in flyway.toml with an actionable error', () => {
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=app"
user = "sa"
password = "pw"

[flyway]
locations = ["classpath:db/migration"]
`
      );
      expect(() => LoadConfig({}, tmpDir)).toThrow(/classpath:.*filesystem:/i);
    });

    it('names the auto-discovered flyway.toml and workarounds when a jdbc:postgresql:// URL breaks a flag-only PostgreSQL run', () => {
      const flywayPath = writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:postgresql://pguser:SUPER_SECRET_PG_PW@localhost:5432/app?password=SUPER_SECRET_PG_PW"
user = "postgres"
password = "pw"
`
      );

      let caught = '';
      try {
        LoadConfig(
          {
            Dialect: 'postgresql',
            Server: 'pg.local',
            Database: 'app',
            User: 'postgres',
            Password: 'secret',
          },
          tmpDir
        );
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }

      expect(caught).toContain('only jdbc:sqlserver:// URLs are supported');
      expect(caught).toContain('auto-discovered');
      expect(caught).toContain(flywayPath);
      expect(caught).toContain('skyway.json');
      expect(caught).toContain('--config');
      expect(caught).not.toContain('SUPER_SECRET_PG_PW');
    });

    it('names the file without saying auto-discovered when --config flyway.toml has a non-SQL-Server URL', () => {
      const flywayPath = writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:postgresql://localhost:5432/app"
user = "postgres"
password = "pw"
`
      );

      let caught = '';
      try {
        LoadConfig({ Config: 'flyway.toml' }, tmpDir);
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }

      expect(caught).toContain('only jdbc:sqlserver:// URLs are supported');
      expect(caught).toContain(flywayPath);
      expect(caught).not.toContain('auto-discovered');
    });

    it('names the auto-discovered flyway.toml and workarounds when an env var inside it is undefined', () => {
      setEnv('PG_ONLY_ENV_PASS', undefined);
      const flywayPath = writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:postgresql://localhost:5432/app"
user = "postgres"
password = "\${PG_ONLY_ENV_PASS}"
`
      );

      let caught = '';
      try {
        LoadConfig(
          {
            Dialect: 'postgresql',
            Server: 'pg.local',
            Database: 'app',
            User: 'postgres',
            Password: 'secret',
          },
          tmpDir
        );
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }

      expect(caught).toContain('PG_ONLY_ENV_PASS');
      expect(caught).toContain('auto-discovered');
      expect(caught).toContain(flywayPath);
      expect(caught).toContain('skyway.json');
      expect(caught).toContain('--config');
    });

    it('allows bypassing an auto-discovered PostgreSQL flyway.toml via an empty skyway.json or --config', () => {
      writeFile(
        'flyway.toml',
        `
[environments.default]
url = "jdbc:postgresql://localhost:5432/ignored_db"
user = "postgres"
password = "pw"
`
      );

      // Workaround 1: --config <other file>
      writeFile('empty-config.json', '{}');
      const viaExplicitConfig = LoadConfig(
        {
          Config: 'empty-config.json',
          Dialect: 'postgresql',
          Server: 'pg.local',
          Database: 'flag_db',
          User: 'postgres',
          Password: 'secret',
        },
        tmpDir
      );
      expect(viaExplicitConfig.Database?.Dialect).toBe('postgresql');
      expect(viaExplicitConfig.Database?.Server).toBe('pg.local');
      expect(viaExplicitConfig.Database?.Port).toBe(5432);
      expect(viaExplicitConfig.Database?.Database).toBe('flag_db');

      // Workaround 2: add a skyway.json (even {}) so it wins auto-discovery over flyway.toml
      writeFile('skyway.json', '{}');
      const viaSkywayJson = LoadConfig(
        {
          Dialect: 'postgresql',
          Server: 'pg.local',
          Database: 'flag_db',
          User: 'postgres',
          Password: 'secret',
        },
        tmpDir
      );
      expect(viaSkywayJson.Database?.Dialect).toBe('postgresql');
      expect(viaSkywayJson.Database?.Server).toBe('pg.local');
      expect(viaSkywayJson.Database?.Port).toBe(5432);
      expect(viaSkywayJson.Database?.Database).toBe('flag_db');
    });
  });
});
