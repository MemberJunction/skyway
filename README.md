# Skyway

A TypeScript-native database migration tool inspired by [Flyway](https://flywaydb.org/), supporting **SQL Server and PostgreSQL** through a pluggable provider interface.

Skyway eliminates the Java dependency required by Flyway while providing the same migration workflow — versioned migrations, baseline support, repeatable migrations, checksum validation, and schema history tracking. Migrations run inside transactions for safe, atomic execution on both dialects.

## Why Skyway?

Flyway is the gold standard for database migrations, but it requires a Java runtime. For TypeScript/JavaScript projects, this means maintaining a Java toolchain alongside Node.js just for migrations. Skyway solves this by reimplementing Flyway's core migration engine natively in TypeScript:

- **No Java required** — runs anywhere Node.js runs
- **Flyway-compatible** — uses the same file naming conventions, history table schema, and checksum algorithm
- **Multi-dialect** — SQL Server and PostgreSQL via dialect-specific provider packages; the engine itself is dialect-agnostic
- **Transaction safety** — wraps migrations in database transactions (both dialects support transactional DDL)
- **Dual interface** — use as a library in your application or as a standalone CLI tool
- **Drop-in replacement** — point Skyway at your existing Flyway migration files *and* Flyway 10+ `flyway.toml` config files and it just works (see [Configuration Files](#configuration-files) for the supported subset and documented exceptions)

## Packages

| Package | Purpose |
|---|---|
| [`@memberjunction/skyway-core`](packages/core) | Migration engine, `Skyway` class, `DatabaseProvider` interface, utilities |
| [`@memberjunction/skyway-sqlserver`](packages/sqlserver) | SQL Server provider (mssql/tedious driver) |
| [`@memberjunction/skyway-postgres`](packages/postgres) | PostgreSQL provider (pg driver) |
| [`@memberjunction/skyway-cli`](packages/cli) | Standalone CLI |

## Usage

### As a Library

Install core + the dialect-specific provider:

```bash
npm install @memberjunction/skyway-core @memberjunction/skyway-sqlserver
# or for PostgreSQL
npm install @memberjunction/skyway-core @memberjunction/skyway-postgres
```

```typescript
import { Skyway } from '@memberjunction/skyway-core';
import { SqlServerProvider } from '@memberjunction/skyway-sqlserver';
// import { PostgresProvider } from '@memberjunction/skyway-postgres';

const provider = new SqlServerProvider({
    Server: 'localhost',
    Database: 'my_app',
    User: 'sa',
    Password: 'secret',
});

const skyway = new Skyway({
    Provider: provider,
    Migrations: {
        Locations: ['./migrations'],
        DefaultSchema: 'dbo',
        BaselineOnMigrate: true,
    },
    Placeholders: {
        'flyway:defaultSchema': 'dbo',
    },
    TransactionMode: 'per-run',
    // Database is optional — Skyway falls back to provider.Config. Only
    // pass it explicitly to override the provider's connection details.
});

// Apply pending migrations
const result = await skyway.Migrate();
console.log(`Applied ${result.MigrationsApplied} migrations`);

// Check migration status
const info = await skyway.Info();
info.forEach(m => console.log(`${m.Version} [${m.State}] ${m.Description}`));

// Validate checksums
const validation = await skyway.Validate();
if (!validation.Valid) {
    console.error('Checksum mismatch detected:', validation.Errors);
}

// Baseline the database at a version
await skyway.Baseline('202601122300');

// Repair history table (remove failed entries, realign checksums)
await skyway.Repair();

// Clean all objects from the schema
await skyway.Clean();

// Create or drop the database
await skyway.CreateDatabase();
await skyway.DropDatabase();

await skyway.Close();
```

### As a CLI

```bash
# Apply pending migrations
skyway migrate --server localhost --database my_app --user sa --password secret --locations ./migrations

# Show migration status
skyway info

# Validate applied migrations against local files
skyway validate

# Clean database (drop all objects in the schema)
skyway clean

# Baseline an existing database at a version
skyway baseline --baseline-version 202601122300

# Repair history table
skyway repair

# Create or drop the database
skyway create-db
skyway drop-db

# Dry-run mode (show what would be applied without executing)
skyway migrate --dry-run

# Quiet mode (suppress per-migration output)
skyway migrate --quiet
```

### Configuration Files

Skyway automatically discovers configuration files in the working directory in the following order (first match wins), or loads an explicit path via `--config <path>`:

1. `skyway.json` — Skyway schema (JSON, PascalCase or camelCase keys)
2. `skyway.config.json` — Skyway schema (JSON)
3. `skyway.toml` — Skyway schema (TOML, PascalCase or camelCase keys)
4. `flyway.toml` — Flyway 10+ schema (TOML, automatically translated to Skyway config)
5. `skyway.config.js` — Skyway schema (CommonJS module)
6. `skyway.config.cjs` — Skyway schema (CommonJS module)

Format detection is strictly by filename (`flyway.toml` uses the Flyway translator; `skyway.toml` uses the native Skyway schema). A `.env` file in the working directory is loaded automatically if present.

> **Note for flag/env-only PostgreSQL runs:** Auto-discovery runs before `--dialect`, CLI flags, and environment variables are applied. If your working directory contains a Flyway `flyway.toml` (for example with a `jdbc:postgresql://` URL) and you invoke Skyway with flags or environment variables alone (such as `skyway migrate --dialect postgresql --server ... --database ...`), Skyway will still auto-load `flyway.toml` and fail fast because `flyway.toml` currently supports `jdbc:sqlserver://` URLs only. To bypass an auto-discovered `flyway.toml`, add a `skyway.json` (even `{}`) or `skyway.toml` so it wins auto-discovery, or pass `--config <other file>`.

#### Environment Variable Interpolation (`${ENV_VAR}` / `${env.ENV_VAR}`)

String values in **all** config formats (JSON, JS/CJS, and TOML) support `${ENV_VAR}` interpolation against `process.env` (including variables loaded from `.env`). In `flyway.toml`, Flyway's native `${env.ENV_VAR}` resolver syntax is also accepted alongside `${ENV_VAR}`. Interpolation applies only to string values (never to keys, numbers, or booleans); unambiguous interpolated strings for typed Skyway fields (such as `Port = "${MYPORT}"`, numeric timeouts, and `"true"`/`"false"` booleans) are coerced to their target types, while invalid values fail fast naming the key and file. Referencing an undefined environment variable fails fast with an error naming the missing variable.

#### Native Skyway Config (`skyway.json` / `skyway.toml`)

Create a `skyway.json` (or `skyway.toml`) in your project root. Both camelCase and PascalCase keys are supported:

```json
{
    "Database": {
        "Server": "localhost",
        "Port": 1433,
        "Database": "my_app",
        "User": "sa",
        "Password": "${SQL_PASSWORD}"
    },
    "Migrations": {
        "Locations": ["./migrations"],
        "DefaultSchema": "dbo",
        "HistoryTable": "flyway_schema_history",
        "BaselineOnMigrate": true,
        "BaselineVersion": "1"
    },
    "Placeholders": {
        "flyway:defaultSchema": "dbo"
    },
    "TransactionMode": "per-migration"
}
```

The equivalent `skyway.toml`:

```toml
TransactionMode = "per-migration"

[Database]
Server = "localhost"
Port = 1433
Database = "my_app"
User = "sa"
Password = "${SQL_PASSWORD}"

[Migrations]
Locations = ["./migrations"]
DefaultSchema = "dbo"
HistoryTable = "flyway_schema_history"
BaselineOnMigrate = true
BaselineVersion = "1"

[Placeholders]
"flyway:defaultSchema" = "dbo"
```

#### Drop-In Flyway 10+ Config (`flyway.toml`)

Skyway reads Flyway 10+ `flyway.toml` files directly — no manual translation required:

```toml
[environments.default]
url = "jdbc:sqlserver://localhost:1433;databaseName=my_app;encrypt=true;trustServerCertificate=true;loginTimeout=30"
user = "sa"
password = "${DB_PASSWORD}"

[flyway]
# Selects [environments.<name>]; defaults to "default" when omitted
environment = "default"
locations = ["filesystem:./migrations"]
defaultSchema = "dbo"
table = "flyway_schema_history"
baselineOnMigrate = true
baselineVersion = "1"
outOfOrder = false

[flyway.placeholders]
# Imported verbatim (unprefixed) — resolves ${defaultSchema} and ${myKey} in SQL
defaultSchema = "dbo"
myKey = "value"
```

Key translation details:

- **`[flyway].environment`** selects the active `[environments.<name>]` block (defaults to `default`). Pointing to a missing environment fails fast and lists available environments.
- **Environment variable syntax**: both `${VAR}` and Flyway's `${env.VAR}` resolver syntax are supported in `flyway.toml` (inactive `[environments.<other>]` blocks are left uninterpolated).
- **TLS defaults**: when `encrypt` or `trustServerCertificate` is omitted from a `flyway.toml` JDBC URL, Skyway applies Microsoft SQL Server JDBC Driver 10.2+ defaults (`Encrypt = true`, `TrustServerCertificate = false`) so migrating Flyway projects do not silently lose encryption or certificate validation. Pass `encrypt=false` or `trustServerCertificate=true` in the URL (or `--trust-server-certificate` on the CLI) to override.
- **`[flyway].locations`** transparently strips the `filesystem:` prefix and passes plain paths through verbatim.
- **`[flyway.placeholders]`** keys are imported verbatim without adding a `flyway:` prefix, alongside built-in `${flyway:*}` placeholders.
- Unrecognised keys under `[flyway]` (such as `mixed` or `cleanDisabled`) and unrecognised JDBC URL properties (such as `packetSize`) log a warning and are ignored rather than breaking drop-in usage.

#### Supported SQL Server JDBC URL Properties

Property names are matched case-insensitively, Microsoft JDBC brace-escaped values (`{...}`, with `}}` for a literal `}`) are unwrapped verbatim, and unbraced URL-encoded values are decoded:

| JDBC fragment | Skyway field | Notes |
|---|---|---|
| `jdbc:sqlserver://HOST` or `;serverName=HOST` | `Database.Server` | Required prefix (`jdbc:sqlserver://`); host may be specified in the URL authority, via `;serverName=HOST`, or both (last wins). Non-`jdbc:sqlserver://` URLs error |
| `:PORT` or `;portNumber=PORT` / `;port=PORT` | `Database.Port` | Optional; defaults to `1433`. Later property overrides an authority `:PORT` |
| `\INSTANCE` or `;instanceName=INSTANCE` | Appended to `Database.Server` | `tedious` accepts `host\instance` when no explicit port is given; if both a named instance and an explicit port (`:PORT`, `portNumber`, or `port`) are present, the explicit port takes precedence and the instance name is ignored with a warning (matching Microsoft's SQL Server JDBC driver) |
| `;databaseName=X` (or `;database=X`) | `Database.Database` | |
| `;encrypt=true\|false` | `Database.Options.Encrypt` | Optional; defaults to `true` in `flyway.toml` (matching Microsoft JDBC Driver 10.2+) |
| `;trustServerCertificate=true\|false` | `Database.Options.TrustServerCertificate` | Optional; defaults to `false` in `flyway.toml` (matching Microsoft JDBC Driver 10.2+) |
| `;loginTimeout=N` | `Database.Options.ConnectionTimeout` | Converted from seconds to milliseconds (`N × 1000`); `0` is treated as unset (default timeout, matching Microsoft's SQL Server JDBC driver) |
| `;applicationName=X` | `Database.Options.AppName` | Parsed by JDBC parser (when supported by config type) |
| `;integratedSecurity=true` | **Hard error** | Windows integrated auth is not supported (see below) |
| Any other property | Warn and skip | Logged by key name instead of silently dropped |

#### Explicitly Not Supported

The following Flyway features are intentionally out of scope and fail fast (or are ignored) with clear diagnostics:

- **Legacy `flyway.conf`** — Flyway 10 deprecated `.conf` in favour of `flyway.toml`; only TOML is supported.
- **Runtime `--environment` CLI flag** — use `[flyway].environment` in `flyway.toml` to select the active environment block.
- **Windows integrated authentication (`integratedSecurity=true`)** — fails at config-load time; use SQL Server login credentials (`user` / `password`) in `[environments.<name>]`.
- **`classpath:` location prefixes** (and non-`filesystem:` URI schemes) — JVM-only; fails at config-load time with instructions to convert to `filesystem:`.
- **Non–SQL-Server JDBC URLs** (`jdbc:postgresql://`, `jdbc:mysql://`, etc.) — `flyway.toml` JDBC translation currently supports `jdbc:sqlserver://` only. Because `flyway.toml` is auto-discovered before `--dialect`, CLI flags, and environment variables are resolved, flag- or env-only runs in a directory containing a PostgreSQL `flyway.toml` will fail at config-load time; add a `skyway.json` (even `{}`) or `skyway.toml`, or pass `--config <other file>` to bypass it.
- **`[flyway].schemas` / `[environments.<name>].schemas` (multi-schema management)** — ignored with a warning. Unlike Flyway, which defaults `defaultSchema` to the first entry of `schemas` when `defaultSchema` is omitted, Skyway falls back to `dbo` (which could treat a database whose history table lives in another schema as unmigrated). Set `[flyway].defaultSchema` explicitly (or pass `--schema` / `SKYWAY_SCHEMA`) when targeting a non-`dbo` schema.
- **Non-environment Flyway property resolvers** (such as `${vault...}`, `${awsSecretsManager...}`, `${gcpSecretManager...}`) — only `${VAR}` and `${env.VAR}` environment variable interpolation are supported.

### Lock Timeout

A migration's DDL (for example `CREATE OR ALTER VIEW`) needs a brief exclusive lock. On a live database, if another query holds a conflicting lock, the migration waits, and every query that arrives after it queues behind it. Set `Database.Options.LockTimeout` (milliseconds) to fail fast instead:

```json
{
    "Database": {
        "Options": { "LockTimeout": 5000 }
    }
}
```

When a statement can't get its lock in time, it fails, the migration rolls back, and nothing is written to the history table, so a rerun resumes at that migration. Skyway applies it at the start of every migration transaction (`SET LOCK_TIMEOUT` on SQL Server, `SET LOCAL lock_timeout` on PostgreSQL). Unset, nothing changes. The value must be an integer from 1 to 2147483647; anything else is an error when Skyway starts. `0` is rejected because SQL Server reads it as "fail at once" and PostgreSQL as "no timeout"; use `1` to fail at once on both.

Migrations with `executeInTransaction=false` run outside a transaction. On PostgreSQL they never get the lock timeout. On SQL Server, `SET LOCK_TIMEOUT` stays on the session after a transaction ends, so such a migration gets it only if a transactional migration ran before it on the same connection.

## Migration File Types

Skyway supports the same three migration types as Flyway:

### Versioned Migrations (`V`)

Run once, tracked by version. Applied in version order.

```
V202506130552__Add_Users_Table.sql
V202506140800__Add_Email_Column.sql
```

### Baseline Migrations (`B`)

Applied only to empty databases (no prior migration history). Used to initialize a schema from scratch.

```
B202601122300__v3.0_Baseline.sql
```

### Repeatable Migrations (`R__`)

Run after all versioned migrations whenever their checksum changes. Useful for views, stored procedures, or metadata refresh operations.

```
R__RefreshMetadata.sql
```

## Naming Convention

```
V{version}__{description}.sql
B{version}__{description}.sql
R__{description}.sql
```

- **Version**: Numeric timestamp (`YYYYMMDDHHMM`) or any sortable numeric string
- **Separator**: Double underscore (`__`)
- **Description**: Underscores converted to spaces for display

## Flyway Compatibility

Skyway aims for compatibility with Flyway's behavior and artifacts:

| Feature | Status |
|---------|--------|
| `flyway_schema_history` table | Compatible |
| `flyway.toml` configuration (Flyway 10+) | Supported (SQL Server JDBC URLs, `[environments.*]`, `[flyway]`, `[flyway.placeholders]`) |
| CRC32 checksums | Compatible |
| Versioned migrations (`V`) | Supported |
| Baseline migrations (`B`) | Supported |
| Repeatable migrations (`R__`) | Supported |
| Placeholder substitution (`${...}`) | Supported (smart — only known placeholders) |
| GO batch separator handling | Supported |
| Transaction wrapping | Supported (per-migration or per-run) |
| Script config files (`<file>.sql.conf`, `executeInTransaction=false`) | Supported (`executeInTransaction` only) |
| Out-of-order migrations | Configurable |
| `clean` command | Supported |
| `baseline` command | Supported |
| `repair` command | Supported |
| `info` command | Supported |
| `validate` command | Supported |
| Dry-run mode | Supported (`--dry-run`) |

## CLI Commands

| Command | Description |
|---------|-------------|
| `skyway migrate` | Apply pending migrations |
| `skyway info` | Show migration status |
| `skyway validate` | Validate applied migration checksums |
| `skyway clean` | Drop all objects in the configured schema |
| `skyway baseline` | Baseline the database at a version |
| `skyway repair` | Remove failed entries and realign checksums |
| `skyway create-db` | Create the target database |
| `skyway drop-db` | Drop the target database |

### CLI Flags

| Flag | Description |
|------|-------------|
| `-s, --server <host>` | SQL Server hostname |
| `-p, --port <port>` | SQL Server port |
| `-d, --database <name>` | Database name |
| `-u, --user <user>` | Database user |
| `-P, --password <pass>` | Database password |
| `-l, --locations <paths>` | Migration locations (comma-separated) |
| `--schema <schema>` | Default schema name |
| `--table <table>` | History table name |
| `--baseline-version <ver>` | Baseline version |
| `--baseline-on-migrate` | Auto-baseline on empty database |
| `--transaction-mode <mode>` | `per-run` (default) or `per-migration` |
| `--dry-run` | Show pending migrations without executing |
| `-q, --quiet` | Suppress per-migration output |
| `--config <path>` | Path to config file |
| `--placeholder <key=value>` | Set a placeholder (repeatable) |

## Improvements Over Flyway

Skyway isn't just a clone — it fixes real pain points with Flyway:

### Atomic Migration Runs (No More Partial Failures)

Flyway executes each SQL statement directly without transaction wrapping. If migration #5 fails halfway through, statements that already executed are committed and **cannot be rolled back**. Your database is left in a broken, partially-migrated state that requires manual intervention to fix.

Skyway takes advantage of SQL Server's transactional DDL support to wrap migrations in transactions. You choose the behavior:

| Mode | Behavior on failure | Use case |
|------|-------------------|----------|
| `per-run` (default) | **All** pending migrations roll back | Maximum safety — your database is either fully migrated or completely untouched |
| `per-migration` | Only the failed migration rolls back; previously completed migrations stay | When you want partial progress preserved |

#### Flyway (No Transaction Safety)

```mermaid
flowchart LR
    A[Migration 1] -->|committed| B[Migration 2]
    B -->|committed| C[Migration 3]
    C -->|committed| D[Migration 4]
    D -->|FAILS halfway| E[Partial State]
    style E fill:#ff6b6b,color:#fff
    style A fill:#51cf66,color:#fff
    style B fill:#51cf66,color:#fff
    style C fill:#51cf66,color:#fff
    style D fill:#ffd43b,color:#333
```

Migrations 1-3 are committed. Migration 4 is half-applied. Database is in a **broken state** requiring manual cleanup.

#### Skyway `per-run` Mode (Default)

```mermaid
flowchart LR
    subgraph TX [Single Transaction]
        A[Migration 1] --> B[Migration 2]
        B --> C[Migration 3]
        C --> D[Migration 4]
    end
    D -->|FAILS| E[ROLLBACK ALL]
    E --> F[Database Unchanged]
    style TX fill:#e7f5ff,stroke:#339af0
    style E fill:#ff6b6b,color:#fff
    style F fill:#51cf66,color:#fff
```

All migrations run inside one transaction. Any failure rolls back **everything**. Database remains exactly as it was.

#### Skyway `per-migration` Mode

```mermaid
flowchart LR
    subgraph TX1 [Transaction 1]
        A[Migration 1]
    end
    subgraph TX2 [Transaction 2]
        B[Migration 2]
    end
    subgraph TX3 [Transaction 3]
        C[Migration 3]
    end
    subgraph TX4 [Transaction 4]
        D[Migration 4]
    end
    TX1 -->|committed| TX2
    TX2 -->|committed| TX3
    TX3 -->|committed| TX4
    TX4 -->|FAILS| E[Migration 4 Rolled Back]
    style TX1 fill:#51cf66,color:#fff
    style TX2 fill:#51cf66,color:#fff
    style TX3 fill:#51cf66,color:#fff
    style TX4 fill:#ffd43b,color:#333
    style E fill:#ff6b6b,color:#fff
```

Migrations 1-3 stay committed. Only migration 4 rolls back cleanly — no partial state.

```typescript
const skyway = new Skyway({
    // ...
    TransactionMode: 'per-run', // all-or-nothing (default)
});
```

### Migrations That Cannot Run in a Transaction

> **Use this only when the database refuses to run a statement inside a transaction.** It is not a general option for speed or convenience: a non-transactional migration gives up Skyway's rollback guarantees. If a statement *can* run in a transaction, leave it in one.

**When it is allowed.** The statement itself must fail inside a transaction, for example:

- PostgreSQL `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY` / `REINDEX ... CONCURRENTLY` (build or drop an index without locking writes on a live database)
- PostgreSQL `ALTER TYPE ... ADD VALUE` on versions that reject it in a transaction block, `VACUUM`, `CREATE DATABASE`

Put only those statements in the migration, nothing else, and mark it with a Flyway-style script config file next to it, named `<migration file>.conf`:

```
migrations/
  V202610081500__add_indexes.sql
  V202610081500__add_indexes.sql.conf    ← contains: executeInTransaction=false
```

Other keys in the `.conf` file are ignored, so files written for Flyway load unchanged.

**What Skyway does with it:**

- **`per-migration`:** the migration runs on its own, without a transaction.
- **`per-run`:** the migrations *before* it are committed first, it runs on its own, and the rest continue in a new transaction. **`per-run` is therefore no longer all-or-nothing for the whole run**: each non-transactional migration splits the run into separately committed parts. If something after it fails, only the part after it rolls back; everything before it, and the migration itself, stay applied.
- **PostgreSQL:** the script is sent one statement at a time, because PostgreSQL runs a multi-statement query string as a single implicit transaction. Statements are split on top-level `;`, respecting quotes, `$$` bodies and comments.

**What you lose.** Nothing in a non-transactional migration can be rolled back. If statement 3 of 5 fails, statements 1 and 2 stay applied, statement 3 may have left something behind, and 4 and 5 never ran. The migration is **not** recorded in the history table, so the next `migrate` runs the **whole script again**, from statement 1.

**Write it so that re-running is safe:**

- One statement per concern, and as few statements as possible (ideally one).
- Make every statement idempotent, e.g. `CREATE INDEX CONCURRENTLY IF NOT EXISTS`, `DROP INDEX CONCURRENTLY IF EXISTS`.
- Don't mix in data changes or ordinary DDL; put those in a normal (transactional) migration.

**Recovering from a failed non-transactional migration:**

1. Read the error, and check what the statements that ran before the failure changed.
2. Fix the cause (lock timeout, duplicate values for a unique index, disk space, …).
3. **PostgreSQL: drop invalid indexes first.** A failed or cancelled `CREATE INDEX CONCURRENTLY` leaves an **invalid** index behind. It is not used by queries but is still maintained on every write, and `CREATE INDEX CONCURRENTLY IF NOT EXISTS` will **skip** it on the retry because the name exists. Find and drop them before re-running:

   ```sql
   SELECT n.nspname AS schema, c.relname AS index
   FROM pg_index i
   JOIN pg_class c ON c.oid = i.indexrelid
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE NOT i.indisvalid;

   DROP INDEX CONCURRENTLY IF EXISTS "schema"."index_name";
   ```
4. Run `migrate` again. The failed migration runs from the start; because it was never recorded in history, no `repair` is needed. In `per-run` mode, migrations committed before it are already in history and are not re-run.

### Smart Placeholder Handling

Flyway treats **every** `${...}` occurrence as a placeholder, which breaks migration files containing JavaScript template literals, embedded code, or other uses of the `${...}` syntax. If your SQL migration inserts a stored procedure body containing `${myVar}`, Flyway will either error out or silently corrupt the value.

Skyway only substitutes **known placeholders**:
- `${flyway:defaultSchema}`, `${flyway:timestamp}`, and other `${flyway:*}` built-in placeholders are always substituted
- User-defined placeholders registered in the `Placeholders` config are substituted
- All other `${...}` patterns are **left untouched**

This means migrations containing JavaScript code, JSON templates, or any other `${...}` syntax work correctly without escaping or workarounds.

### Large String Support (No 4000-Character Truncation)

Flyway's JDBC-based execution can truncate or corrupt strings longer than 4000 characters — a known limitation when working with `NVARCHAR(MAX)` columns. This is problematic for migrations that insert large text values (code, HTML, JSON blobs, etc.).

Skyway uses the `mssql` (tedious) driver with explicit `NVARCHAR(MAX)` type declarations, ensuring strings of any length are transmitted to SQL Server intact. No truncation, no corruption, regardless of string size.

## SQL Server Transaction Support

Unlike MySQL or PostgreSQL, SQL Server supports transactional DDL — `CREATE TABLE`, `ALTER TABLE`, and most schema changes can be rolled back within a transaction. Skyway takes full advantage of this with its `per-run` and `per-migration` transaction modes (see [Atomic Migration Runs](#atomic-migration-runs-no-more-partial-failures) above).

## Development

```bash
npm install
npm run build
npm test
```

## License

Skyway is part of MemberJunction, licensed under the [Business Source License 1.1](./LICENSE) — full source on GitHub, free and unrestricted for nonprofits, forever.
