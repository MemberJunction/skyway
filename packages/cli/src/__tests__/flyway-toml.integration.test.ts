/**
 * Real SQL Server integration tests for Flyway 10+ `flyway.toml` drop-in support.
 *
 * Opt-in via `SKYWAY_MSSQL_INTEGRATION=1` (requires a running SQL Server 2022
 * container; see `sqlserver-fixture.ts` for host/port/password env vars).
 *
 * Optional Flyway (Java) cross-validation test runs when BOTH
 * `SKYWAY_MSSQL_INTEGRATION=1` and `SKYWAY_FLYWAY_CROSSCHECK=1` are set
 * (using `SKYWAY_FLYWAY_BIN ?? 'flyway'`).
 *
 * Expected divergences between Flyway (Java) and Skyway:
 * - `SCHEMA` creation marker (`installed_rank = 0`, `type = 'SCHEMA'`): on a fresh
 *   history table, Skyway core (`packages/core/src/core/skyway.ts`) always inserts
 *   a rank-0 `SCHEMA` marker even when the target schema already exists (such as
 *   `dbo`). Flyway's `DbSchemas.create` only inserts a `SCHEMA` marker for schemas
 *   that Flyway itself created, so on an existing `dbo` schema Flyway omits the
 *   rank-0 row. Both tools assign `installed_rank = 1, 2, ...` to applied migrations,
 *   so the cross-check verifies this marker divergence explicitly and compares all
 *   non-`SCHEMA` migration rows byte-for-byte.
 * - Transaction rollback on failure (not exercised by the happy-path cross-check
 *   below): Skyway's default `per-run` mode rolls back the entire migration run on
 *   failure, whereas Flyway commits each prior migration before a later migration
 *   fails.
 * - Timing columns (`installed_on`, `execution_time`) are exempt from comparison.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Skyway } from '@memberjunction/skyway-core';
import { SqlServerProvider } from '@memberjunction/skyway-sqlserver';
import { LoadConfig } from '../config-loader';
import { INTEGRATED_SECURITY_ERROR_MESSAGE } from '../jdbc-url';
import {
  createTempDatabase,
  getSqlServerConnectionParams,
  TempDatabaseHandle,
} from './sqlserver-fixture';

const FIXTURE_DIR = path.resolve(__dirname, 'fixtures', 'flyway-toml');
const FIXTURE_MIGRATIONS_DIR = path.join(FIXTURE_DIR, 'migrations');
const RUN_MSSQL_INTEGRATION = process.env.SKYWAY_MSSQL_INTEGRATION === '1';
const RUN_FLYWAY_CROSSCHECK =
  RUN_MSSQL_INTEGRATION && process.env.SKYWAY_FLYWAY_CROSSCHECK === '1';

describe.skipIf(!RUN_MSSQL_INTEGRATION)('flyway.toml SQL Server integration tests', () => {
  let tempDb: TempDatabaseHandle;
  let workDir: string;
  let savedPasswordEnv: string | undefined;

  beforeEach(async () => {
    const params = getSqlServerConnectionParams();
    tempDb = await createTempDatabase(params);
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-flyway-it-'));
    savedPasswordEnv = process.env.DB_PASSWORD;
    process.env.DB_PASSWORD = params.Password;
  });

  afterEach(async () => {
    if (savedPasswordEnv === undefined) {
      delete process.env.DB_PASSWORD;
    } else {
      process.env.DB_PASSWORD = savedPasswordEnv;
    }
    vi.restoreAllMocks();
    if (fs.existsSync(workDir)) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
    if (tempDb) {
      await tempDb.Drop();
    }
  });

  function writeWorkToml(tomlContent: string): string {
    const filePath = path.join(workDir, 'flyway.toml');
    fs.writeFileSync(filePath, tomlContent, 'utf-8');
    return filePath;
  }

  it('baseline: skyway info against an empty temp DB returns no applied rows', async () => {
    const emptyMigrationsDir = path.join(workDir, 'empty-migrations');
    fs.mkdirSync(emptyMigrationsDir, { recursive: true });

    writeWorkToml(`
[environments.default]
url = "${tempDb.JdbcUrl}"
user = "${tempDb.Params.User}"
password = "\${DB_PASSWORD}"

[flyway]
locations = ["filesystem:${emptyMigrationsDir}"]
defaultSchema = "dbo"
`);

    const config = LoadConfig({}, workDir);
    const skyway = new Skyway(config);
    try {
      const statuses = await skyway.Info();
      expect(statuses).toEqual([]);
    } finally {
      await skyway.Close();
    }
  });

  it('drop-in fixture flyway.toml runs migrate end-to-end and populates flyway_schema_history', async () => {
    const baseToml = fs.readFileSync(path.join(FIXTURE_DIR, 'flyway.toml'), 'utf-8');
    const configuredToml = baseToml
      .replace(/url = ".*"/, `url = "${tempDb.JdbcUrl}"`)
      .replace(/user = ".*"/, `user = "${tempDb.Params.User}"`)
      .replace('filesystem:./migrations', `filesystem:${FIXTURE_MIGRATIONS_DIR}`);
    writeWorkToml(configuredToml);

    const config = LoadConfig({}, workDir);
    const skyway = new Skyway(config);
    try {
      const result = await skyway.Migrate();
      expect(result.Success).toBe(true);
      expect(result.MigrationsApplied).toBe(4);
      expect(result.CurrentVersion).toBe('002');
    } finally {
      await skyway.Close();
    }

    const verifier = new SqlServerProvider(config.Database!);
    await verifier.Connect();
    try {
      const historyRows = await verifier.Query<{
        installed_rank: number;
        version: string | null;
        description: string;
        type: string;
        script: string;
        checksum: number | null;
        success: boolean;
      }>(`
        SELECT installed_rank, version, description, type, script, checksum, success
        FROM [dbo].[flyway_schema_history]
        ORDER BY installed_rank
      `);

      // Skyway core always inserts a rank-0 SCHEMA marker on a fresh history table
      // even when `dbo` already exists; assert it separately from migration rows.
      const schemaRows = historyRows.filter((r) => r.type === 'SCHEMA');
      expect(schemaRows).toHaveLength(1);
      expect(schemaRows[0].installed_rank).toBe(0);

      const migrationRows = historyRows.filter((r) => r.type !== 'SCHEMA');
      expect(migrationRows).toHaveLength(4);
      expect(migrationRows.map((r) => r.version)).toEqual(['000', '001', '002', null]);
      expect(migrationRows.map((r) => r.type)).toEqual(['SQL_BASELINE', 'SQL', 'SQL', 'SQL']);
      expect(migrationRows.every((r) => r.success === true)).toBe(true);

      const metaRows = await verifier.Query<{ meta_key: string; meta_value: string }>(
        'SELECT meta_key, meta_value FROM [dbo].[app_meta]'
      );
      expect(metaRows).toEqual([{ meta_key: 'source', meta_value: 'skyway_dropin' }]);

      const widgetRows = await verifier.Query<{ name: string; schema_origin: string }>(
        'SELECT name, schema_origin FROM [dbo].[vw_widget_summary]'
      );
      expect(widgetRows).toEqual([{ name: 'skyway_dropin', schema_origin: 'dbo' }]);
    } finally {
      await verifier.Disconnect();
    }
  });

  it('malformed JDBC URL fails at load time and never opens a DB connection', () => {
    const connectSpy = vi.spyOn(SqlServerProvider.prototype, 'Connect');
    writeWorkToml(`
[environments.default]
url = "jdbc:postgresql://localhost:5432/not_sqlserver"
user = "sa"
password = "\${DB_PASSWORD}"
`);

    expect(() => LoadConfig({}, workDir)).toThrow(/jdbc:sqlserver:\/\//i);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('integratedSecurity=true fails with the design-D2 error message verbatim before connecting', () => {
    const connectSpy = vi.spyOn(SqlServerProvider.prototype, 'Connect');
    writeWorkToml(`
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=${tempDb.DatabaseName};integratedSecurity=true"
`);

    expect(() => LoadConfig({}, workDir)).toThrow(INTEGRATED_SECURITY_ERROR_MESSAGE);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('substitutes unprefixed [flyway.placeholders].defaultSchema in migration SQL', async () => {
    const customMigrations = path.join(workDir, 'migrations');
    fs.mkdirSync(customMigrations, { recursive: true });
    fs.writeFileSync(
      path.join(customMigrations, 'V001__Placeholder_Table.sql'),
      'CREATE TABLE [${defaultSchema}].[placeholder_check] ([id] INT NOT NULL);\n',
      'utf-8'
    );

    writeWorkToml(`
[environments.default]
url = "${tempDb.JdbcUrl}"
user = "${tempDb.Params.User}"
password = "\${DB_PASSWORD}"

[flyway]
locations = ["filesystem:${customMigrations}"]
defaultSchema = "dbo"

[flyway.placeholders]
defaultSchema = "dbo"
`);

    const config = LoadConfig({}, workDir);
    const skyway = new Skyway(config);
    try {
      const result = await skyway.Migrate();
      expect(result.Success).toBe(true);
      expect(result.MigrationsApplied).toBe(1);
    } finally {
      await skyway.Close();
    }

    const verifier = new SqlServerProvider(config.Database!);
    await verifier.Connect();
    try {
      const rows = await verifier.Query<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = 'placeholder_check'`
      );
      expect(rows[0]?.cnt).toBe(1);
    } finally {
      await verifier.Disconnect();
    }
  });

  it('selects [environments.dev] when [flyway].environment = "dev" instead of default', async () => {
    const customMigrations = path.join(workDir, 'migrations');
    fs.mkdirSync(customMigrations, { recursive: true });
    fs.writeFileSync(
      path.join(customMigrations, 'V001__Dev_Env_Table.sql'),
      'CREATE TABLE [dbo].[dev_env_marker] ([id] INT NOT NULL);\n',
      'utf-8'
    );

    writeWorkToml(`
[flyway]
environment = "dev"
locations = ["filesystem:${customMigrations}"]
defaultSchema = "dbo"

[environments.default]
url = "jdbc:sqlserver://unreachable-default-host:1433;databaseName=wrong_db"
user = "wrong"
password = "\${UNUSED_DEFAULT_PASS}"

[environments.dev]
url = "${tempDb.JdbcUrl}"
user = "${tempDb.Params.User}"
password = "\${DB_PASSWORD}"
`);

    const config = LoadConfig({}, workDir);
    expect(config.Database?.Database).toBe(tempDb.DatabaseName);

    const skyway = new Skyway(config);
    try {
      const result = await skyway.Migrate();
      expect(result.Success).toBe(true);
      expect(result.MigrationsApplied).toBe(1);
    } finally {
      await skyway.Close();
    }
  });
});

describe.skipIf(!RUN_FLYWAY_CROSSCHECK)(
  'flyway.toml cross-validation against Flyway (Java)',
  () => {
    let dbA: TempDatabaseHandle;
    let dbB: TempDatabaseHandle;
    let workDirA: string;
    let workDirB: string;

    beforeEach(async () => {
      const params = getSqlServerConnectionParams();
      dbA = await createTempDatabase(params);
      dbB = await createTempDatabase(params);
      workDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-flyway-a-'));
      workDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-flyway-b-'));
    });

    afterEach(async () => {
      for (const dir of [workDirA, workDirB]) {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
      if (dbA) await dbA.Drop();
      if (dbB) await dbB.Drop();
    });

    it('produces byte-equivalent flyway_schema_history rows compared to Flyway (Java)', async () => {
      const flywayBin = process.env.SKYWAY_FLYWAY_BIN ?? 'flyway';
      const baseToml = fs.readFileSync(path.join(FIXTURE_DIR, 'flyway.toml'), 'utf-8');

      const buildToml = (db: TempDatabaseHandle) =>
        baseToml
          .replace(/url = ".*"/, `url = "${db.JdbcUrl}"`)
          .replace(/user = ".*"/, `user = "${db.Params.User}"`)
          .replace(/password = ".*"/, `password = "${db.Params.Password}"`)
          .replace('filesystem:./migrations', `filesystem:${FIXTURE_MIGRATIONS_DIR}`);

      fs.writeFileSync(path.join(workDirA, 'flyway.toml'), buildToml(dbA), 'utf-8');
      fs.writeFileSync(path.join(workDirB, 'flyway.toml'), buildToml(dbB), 'utf-8');

      // 1. Run Flyway (Java) against database A
      execFileSync(flywayBin, ['migrate'], { cwd: workDirA, stdio: 'pipe' });

      // 2. Run Skyway against database B using the identical flyway.toml shape
      const skywayConfig = LoadConfig({}, workDirB);
      const skyway = new Skyway(skywayConfig);
      try {
        const result = await skyway.Migrate();
        expect(result.Success).toBe(true);
      } finally {
        await skyway.Close();
      }

      // 3. Diff flyway_schema_history (exempting installed_on and execution_time)
      const queryHistory = async (db: TempDatabaseHandle) => {
        const provider = new SqlServerProvider({
          Dialect: 'sqlserver',
          Server: db.Params.Host,
          Port: db.Params.Port,
          Database: db.DatabaseName,
          User: db.Params.User,
          Password: db.Params.Password,
          Options: { Encrypt: false, TrustServerCertificate: true },
        });
        await provider.Connect();
        try {
          return await provider.Query<{
            installed_rank: number;
            version: string | null;
            description: string;
            type: string;
            script: string;
            checksum: number | null;
            success: boolean;
          }>(`
            SELECT installed_rank, version, description, type, script, checksum, success
            FROM [dbo].[flyway_schema_history]
            ORDER BY installed_rank
          `);
        } finally {
          await provider.Disconnect();
        }
      };

      const rowsA = await queryHistory(dbA);
      const rowsB = await queryHistory(dbB);

      // Skyway core always writes a rank-0 SCHEMA marker on a fresh history table
      // even when `dbo` already exists, whereas Flyway only writes a SCHEMA row for
      // schemas it created. Verify that expected divergence explicitly, then assert
      // byte-equivalent migration rows (installed_rank, version, description, type,
      // script, checksum, success).
      const schemaRowsA = rowsA.filter((r) => r.type === 'SCHEMA');
      const schemaRowsB = rowsB.filter((r) => r.type === 'SCHEMA');
      expect(schemaRowsA).toHaveLength(0);
      expect(schemaRowsB).toHaveLength(1);
      expect(schemaRowsB[0].installed_rank).toBe(0);

      const migrationRowsA = rowsA.filter((r) => r.type !== 'SCHEMA');
      const migrationRowsB = rowsB.filter((r) => r.type !== 'SCHEMA');
      expect(migrationRowsA).toHaveLength(4);
      expect(migrationRowsB).toEqual(migrationRowsA);
    });
  }
);
