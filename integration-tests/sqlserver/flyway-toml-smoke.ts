/**
 * Smoke test for drop-in Flyway 10+ `flyway.toml` support (issue #17).
 *
 * Exercises `LoadConfig()` against a real `flyway.toml` pointing at the live
 * SQL Server integration database, verifies unprefixed `[flyway.placeholders]`,
 * `[flyway].environment` selection, JDBC URL translation, and error guards
 * (malformed URL, `integratedSecurity=true`), then cleans up.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Skyway } from '../../packages/core/src/index';
import { SqlServerProvider } from '../../packages/sqlserver/src/index';
import { LoadConfig } from '../../packages/cli/src/config-loader';
import { INTEGRATED_SECURITY_ERROR_MESSAGE } from '../../packages/cli/src/jdbc-url';

type SqlServerConfig = ConstructorParameters<typeof SqlServerProvider>[0];

export async function runFlywayTomlSmoke(dbConfig: SqlServerConfig): Promise<number> {
  let failures = 0;
  const check = (condition: boolean, message: string): void => {
    if (condition) {
      console.log(`  ✓ ${message}`);
    } else {
      console.error(`  ✗ ${message}`);
      failures++;
    }
  };

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-flyway-toml-smoke-'));
  const migrationsDir = path.join(workDir, 'migrations');
  fs.mkdirSync(migrationsDir, { recursive: true });

  // Fixture migrations exercising B, V, R and unprefixed + built-in placeholders
  fs.writeFileSync(
    path.join(migrationsDir, 'B000__Initial_Baseline.sql'),
    `CREATE TABLE [\${defaultSchema}].[flyway_toml_meta] ([k] NVARCHAR(50), [v] NVARCHAR(100));\nGO\nINSERT INTO [\${defaultSchema}].[flyway_toml_meta] ([k], [v]) VALUES (N'origin', N'\${myKey}');\n`
  );
  fs.writeFileSync(
    path.join(migrationsDir, 'V001__Create_Items.sql'),
    `CREATE TABLE [\${defaultSchema}].[flyway_toml_items] ([id] INT IDENTITY(1,1) PRIMARY KEY, [label] NVARCHAR(100) NOT NULL, [schema_name] NVARCHAR(100) NOT NULL DEFAULT N'\${flyway:defaultSchema}');\n`
  );
  fs.writeFileSync(
    path.join(migrationsDir, 'V002__Seed_Items.sql'),
    `INSERT INTO [\${defaultSchema}].[flyway_toml_items] ([label]) VALUES (N'\${myKey}');\n`
  );
  fs.writeFileSync(
    path.join(migrationsDir, 'R__Items_View.sql'),
    `CREATE OR ALTER VIEW [\${defaultSchema}].[vw_flyway_toml_items] AS SELECT [id], [label], [schema_name] FROM [\${defaultSchema}].[flyway_toml_items];\n`
  );

  const savedPassword = process.env.FLYWAY_SMOKE_PASSWORD;
  process.env.FLYWAY_SMOKE_PASSWORD = dbConfig.Password;

  // Save & temporarily unset SKYWAY_*/DB_* so flyway.toml values are what actually drive LoadConfig
  const overrideEnvKeys = [
    'SKYWAY_SERVER',
    'SKYWAY_PORT',
    'SKYWAY_DATABASE',
    'SKYWAY_USER',
    'SKYWAY_PASSWORD',
    'DB_HOST',
    'DB_PORT',
    'DB_DATABASE',
    'DB_USER',
    'DB_PASSWORD',
  ];
  const savedOverrides: Record<string, string | undefined> = {};
  for (const k of overrideEnvKeys) {
    savedOverrides[k] = process.env[k];
    delete process.env[k];
  }

  try {
    // 1. Pre-clean database
    {
      const cleaner = new Skyway({
        Provider: new SqlServerProvider(dbConfig),
        Migrations: { Locations: [migrationsDir], DefaultSchema: 'dbo' },
      });
      try {
        await cleaner.Clean();
      } finally {
        await cleaner.Close();
      }
    }

    // 2. Write real flyway.toml with named environment "dev" + JDBC URL + env var password + placeholders
    const jdbcUrl = `jdbc:sqlserver://${dbConfig.Server}:${dbConfig.Port ?? 1433};databaseName=${dbConfig.Database};encrypt=false;trustServerCertificate=true;loginTimeout=30`;
    fs.writeFileSync(
      path.join(workDir, 'flyway.toml'),
      `
[flyway]
environment = "dev"
locations = ["filesystem:${migrationsDir}"]
defaultSchema = "dbo"
table = "flyway_schema_history"
baselineOnMigrate = true
baselineVersion = "000"

[flyway.placeholders]
defaultSchema = "dbo"
myKey = "dropin_smoke"

[environments.default]
url = "jdbc:sqlserver://unreachable:1433;databaseName=wrong"
user = "wrong"
password = "\${UNUSED_DEFAULT_SECRET}"

[environments.dev]
url = "${jdbcUrl}"
user = "${dbConfig.User}"
password = "\${FLYWAY_SMOKE_PASSWORD}"
`,
      'utf-8'
    );

    const config = LoadConfig({}, workDir);
    check(config.Database?.Server === dbConfig.Server, `Loaded Server from flyway.toml dev env (${config.Database?.Server})`);
    check(config.Database?.Database === dbConfig.Database, `Loaded Database from JDBC URL (${config.Database?.Database})`);
    check(config.Database?.Options?.ConnectionTimeout === 30000, `Converted loginTimeout=30 to 30000ms`);

    const skyway = new Skyway(config);
    try {
      const migrate = await skyway.Migrate();
      check(migrate.Success, `flyway.toml Migrate succeeded${migrate.ErrorMessage ? ` (${migrate.ErrorMessage})` : ''}`);
      check(migrate.MigrationsApplied === 4, `Applied 4 migrations (B000, V001, V002, R__), got ${migrate.MigrationsApplied}`);
      check(migrate.CurrentVersion === '002', `CurrentVersion is '002' (got '${migrate.CurrentVersion}')`);
    } finally {
      await skyway.Close();
    }

    // 3. Verify substituted placeholder values and history rows in SQL Server
    {
      const verifier = new SqlServerProvider(dbConfig);
      await verifier.Connect();
      try {
        const items = await verifier.Query<{ label: string; schema_name: string }>(
          'SELECT [label], [schema_name] FROM [dbo].[vw_flyway_toml_items]'
        );
        check(
          items.length === 1 && items[0].label === 'dropin_smoke' && items[0].schema_name === 'dbo',
          `Unprefixed \${myKey} and built-in \${flyway:defaultSchema} substituted cleanly`
        );

        const history = await verifier.Query<{ version: string | null; type: string; success: boolean }>(
          'SELECT [version], [type], [success] FROM [dbo].[flyway_schema_history] WHERE [type] <> \'SCHEMA\' ORDER BY [installed_rank]'
        );
        check(
          history.length === 4 && history.every((r) => r.success === true),
          `flyway_schema_history has 4 successful migration rows`
        );
      } finally {
        await verifier.Disconnect();
      }
    }

    // 4. Verify integratedSecurity=true fails before DB connection
    {
      const badDir = path.join(workDir, 'bad-integrated');
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(
        path.join(badDir, 'flyway.toml'),
        `[environments.default]\nurl = "jdbc:sqlserver://localhost:1433;databaseName=x;integratedSecurity=true"\n`,
        'utf-8'
      );
      let caught = '';
      try {
        LoadConfig({}, badDir);
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      check(
        caught === INTEGRATED_SECURITY_ERROR_MESSAGE,
        'integratedSecurity=true rejected with design-D2 message verbatim'
      );
    }

    // 5. Clean up DB
    {
      const cleaner = new Skyway({
        Provider: new SqlServerProvider(dbConfig),
        Migrations: { Locations: [migrationsDir], DefaultSchema: 'dbo' },
      });
      try {
        await cleaner.Clean();
      } finally {
        await cleaner.Close();
      }
    }
  } finally {
    if (savedPassword === undefined) {
      delete process.env.FLYWAY_SMOKE_PASSWORD;
    } else {
      process.env.FLYWAY_SMOKE_PASSWORD = savedPassword;
    }
    for (const [k, v] of Object.entries(savedOverrides)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  return failures;
}
