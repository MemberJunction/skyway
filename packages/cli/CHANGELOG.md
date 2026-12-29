# @memberjunction/skyway-cli

## 0.9.1

### Patch Changes

- ee30441: Add drop-in support for Flyway 10+ `flyway.toml` and native `skyway.toml` configuration files, including SQL Server JDBC URL parsing (`jdbc:sqlserver://...` with `serverName`/`portNumber`/`port`/`instanceName` target properties, Microsoft JDBC 10.2+ TLS defaults, explicit-port precedence over named instances, and brace-escaped `{...}` property values), `[flyway].environment` selection, `${env.VAR}` resolver support in `flyway.toml`, `filesystem:` location prefix stripping, verbatim unprefixed `[flyway.placeholders]` import, and actionable errors for unsupported items (`integratedSecurity=true`, `classpath:` locations, non–SQL-Server JDBC URLs).

  **Behaviour changes:**

  - **Auto-discovery of `flyway.toml` in the working directory:** `flyway.toml` (and `skyway.toml`) are now auto-discovered in the working directory before `--dialect`, CLI flags, or environment variables are resolved. Previously, flag- or environment-only invocations (such as `skyway migrate --dialect postgresql --server ... --database ...`) ignored a `flyway.toml` in the working directory; now that file is auto-loaded first, so a `flyway.toml` containing a non–SQL-Server JDBC URL (e.g. `jdbc:postgresql://...`) or undefined `${VAR}` references fails fast at config-load time with an error naming the auto-discovered file. **Workaround:** add a `skyway.json` (even `{}`) or `skyway.toml` so it takes precedence over `flyway.toml` in auto-discovery, or pass `--config <other file>`.
  - **`${ENV_VAR}` interpolation in JSON/JS configs:** `${VAR}` references inside string values are now interpolated uniformly across JSON, JS/CJS, and TOML config files using `process.env`. Any `${VAR}` referencing an undefined environment variable now fails fast at config-load time with an error naming the missing variable instead of passing the literal `${VAR}` string through to the database driver.
  - **Stricter dialect and config field-type validation:** Unrecognised database dialect values (anything other than `"sqlserver"` or `"postgresql"` in config files, `--dialect`, or `SKYWAY_DIALECT`) and invalid non-null field types in JSON/JS/TOML configs (such as non-numeric `Port`, non-boolean `Encrypt`/`TrustServerCertificate`, non-array `Migrations.Locations`, or invalid `TransactionMode`) now fail fast with an error naming the key and file rather than silently falling back to defaults. Unambiguous interpolated strings (e.g. `Port = "${MYPORT}"`, `"true"`/`"false"`) are coerced to their target types, and `null` values in JSON/JS configs continue to be treated as unset so environment variables, CLI flags, and defaults apply as before.
  - @memberjunction/skyway-core@0.9.1
  - @memberjunction/skyway-postgres@0.9.1
  - @memberjunction/skyway-sqlserver@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies [43e1175]
  - @memberjunction/skyway-core@0.9.0
  - @memberjunction/skyway-postgres@0.9.0
  - @memberjunction/skyway-sqlserver@0.9.0

## 0.8.0

### Minor Changes

- ed8398c: New optional `Database.Options.LockTimeout` (milliseconds), so a migration that can't get a lock fails fast instead of blocking every query on a live database.

  - When set, each migration transaction starts with `SET LOCK_TIMEOUT <n>` (SQL Server) or `SET LOCAL lock_timeout = '<n>ms'` (PostgreSQL). A statement that waits longer fails, the migration rolls back, and nothing is recorded in the history table, so a rerun resumes there.
  - Unset, behavior is unchanged: no extra statement runs.
  - The value must be an integer from 1 to 2147483647; anything else throws when the provider is created. `0` is rejected because SQL Server and PostgreSQL read it in opposite ways. New `validateLockTimeout` / `LOCK_TIMEOUT_MAX_MS` exports.
  - The CLI reads it from the config file (`lockTimeout` or `LockTimeout`).

### Patch Changes

- Updated dependencies [ed8398c]
  - @memberjunction/skyway-core@0.8.0
  - @memberjunction/skyway-sqlserver@0.8.0
  - @memberjunction/skyway-postgres@0.8.0

## 0.7.1

### Patch Changes

- Updated dependencies [9bcd730]
  - @memberjunction/skyway-core@0.7.1
  - @memberjunction/skyway-postgres@0.7.1
  - @memberjunction/skyway-sqlserver@0.7.1

## 0.7.0

### Patch Changes

- Updated dependencies [291d31b]
  - @memberjunction/skyway-core@0.7.0
  - @memberjunction/skyway-postgres@0.7.0
  - @memberjunction/skyway-sqlserver@0.7.0

## 0.6.2

### Patch Changes

- Updated dependencies [108cfb6]
  - @memberjunction/skyway-core@0.6.2
  - @memberjunction/skyway-postgres@0.6.2
  - @memberjunction/skyway-sqlserver@0.6.2

## 0.6.1

### Patch Changes

- Updated dependencies [75eff77]
  - @memberjunction/skyway-core@0.6.1
  - @memberjunction/skyway-postgres@0.6.1
  - @memberjunction/skyway-sqlserver@0.6.1

## 0.6.0

### Minor Changes

- 668641e: Multi-dialect provider support

  Skyway now supports both SQL Server and PostgreSQL through a pluggable
  `DatabaseProvider` interface. The migration engine (scanning, resolving,
  checksums, placeholders, history tracking, transactional batching) is
  dialect-agnostic; each database-specific concern lives in a provider package
  that callers install alongside `skyway-core`.

  ## What's new

  - **`DatabaseProvider` interface** in `skyway-core` — defines connection
    lifecycle, transaction management, history-table operations, script
    splitting, and schema cleanup. Any dialect can be added by implementing
    this interface in its own package.
  - **`@memberjunction/skyway-sqlserver`** — SQL Server provider (mssql/tedious
    driver). Replaces the built-in SQL Server logic that lived in skyway-core
    pre-0.6.
  - **`@memberjunction/skyway-postgres`** — new PostgreSQL provider (pg driver)
    with PG-native DDL, history-table SQL, schema cleanup (FKs, views,
    functions, types, sequences, tables), and parameterized queries via `$N`
    placeholders.
  - **`validateSqlIdentifier()`** utility in `skyway-core` — strict
    `/^[A-Za-z_][A-Za-z_0-9]*$/` whitelist for identifiers that must be
    interpolated (schema/table/db names). Applied at every provider entry
    point that takes an identifier from a caller, so invalid or
    injection-shaped input is rejected before any SQL is built.

  ## Usage

  Install the dialect provider alongside core:

  ```bash
  npm install @memberjunction/skyway-core @memberjunction/skyway-postgres
  ```

  ```typescript
  import { Skyway } from "@memberjunction/skyway-core";
  import { PostgresProvider } from "@memberjunction/skyway-postgres";

  const provider = new PostgresProvider({
    Server: "localhost",
    Database: "my_app",
    User: "postgres",
    Password: "secret",
  });

  const skyway = new Skyway({
    Migrations: { Locations: ["./migrations"], DefaultSchema: "public" },
    Provider: provider,
  });

  await skyway.Migrate();
  ```

  `SkywayConfig.Database` is now optional — when omitted, Skyway falls back to
  the `Provider.Config` the provider was constructed with. Pass `Database`
  explicitly only when you want to override what the provider was configured
  with (rare).

  ## Migration from 0.5.x

  The `Skyway` class API (`Migrate()`, `Info()`, `Validate()`, `Baseline()`,
  `Repair()`, `Clean()`) is unchanged. Existing SQL Server users update to
  0.6.0 by:

  1. Installing `@memberjunction/skyway-sqlserver` alongside `skyway-core`
  2. Passing a `SqlServerProvider` instance via `SkywayConfig.Provider`

  No migration file, history-table, or checksum changes. The SQL Server
  provider matches 0.5.x behavior exactly, including transaction semantics
  and history-table DDL.

  ## Security

  `validateSqlIdentifier()` runs at every public provider entry point that
  interpolates an identifier (schema, database, history-table name). Inputs
  that match the whitelist succeed; anything else throws with a descriptive
  error. Where we can parameterize the value portion of a query (e.g.
  `DB_ID(@dbName)` on SQL Server, `WHERE datname = $1` on PG), we do —
  defense in depth.

### Patch Changes

- Updated dependencies [668641e]
  - @memberjunction/skyway-core@0.6.0
  - @memberjunction/skyway-sqlserver@0.6.0
  - @memberjunction/skyway-postgres@0.6.0

## 0.5.3

### Patch Changes

- Updated dependencies [f7c7ae4]
  - @memberjunction/skyway-core@0.5.3

## 0.5.2

### Patch Changes

- 0b0c016: Add README files for npm package pages
- Updated dependencies [0b0c016]
  - @memberjunction/skyway-core@0.5.2

## 0.5.1

### Patch Changes

- 74ff7bd: Initial npm publish with OIDC trusted publishing
- Updated dependencies [74ff7bd]
  - @memberjunction/skyway-core@0.5.1
