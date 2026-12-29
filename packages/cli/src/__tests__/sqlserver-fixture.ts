/**
 * Temp-database harness for real SQL Server integration tests in Vitest.
 *
 * Assumes a local Docker SQL Server container (`mcr.microsoft.com/mssql/server:2022-latest`),
 * defaulting to:
 *   - Host:     `SKYWAY_MSSQL_HOST`     ?? `'localhost'`
 *   - Port:     `SKYWAY_MSSQL_PORT`     ?? `1433`
 *   - User:     `SKYWAY_MSSQL_USER`     ?? `'sa'`
 *   - Password: `SKYWAY_MSSQL_PASSWORD` ?? `'VeryStr0ngP@ssw0rd'`
 *
 * Opt-in via `SKYWAY_MSSQL_INTEGRATION=1` so `npm test` runs cleanly in environments
 * without a live SQL Server instance. Each test receives an isolated `skyway_test_<id>`
 * database that is dropped in teardown to leave zero residue.
 */

import * as crypto from 'node:crypto';
import { SqlServerProvider } from '@memberjunction/skyway-sqlserver';
import { DatabaseConfig } from '@memberjunction/skyway-core';

export interface SqlServerConnectionParams {
  Host: string;
  Port: number;
  User: string;
  Password: string;
}

export function getSqlServerConnectionParams(): SqlServerConnectionParams {
  return {
    Host: process.env.SKYWAY_MSSQL_HOST ?? 'localhost',
    Port: Number(process.env.SKYWAY_MSSQL_PORT ?? 1433),
    User: process.env.SKYWAY_MSSQL_USER ?? 'sa',
    Password: process.env.SKYWAY_MSSQL_PASSWORD ?? 'VeryStr0ngP@ssw0rd',
  };
}

export interface TempDatabaseHandle {
  DatabaseName: string;
  Params: SqlServerConnectionParams;
  JdbcUrl: string;
  Drop: () => Promise<void>;
}

/**
 * Creates a fresh `skyway_test_<uuid>` database on the configured SQL Server
 * container and returns a handle whose `Drop()` tears it down cleanly.
 */
export async function createTempDatabase(
  params: SqlServerConnectionParams = getSqlServerConnectionParams()
): Promise<TempDatabaseHandle> {
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const databaseName = `skyway_test_${id}`;

  const masterConfig: DatabaseConfig = {
    Dialect: 'sqlserver',
    Server: params.Host,
    Port: params.Port,
    Database: 'master',
    User: params.User,
    Password: params.Password,
    Options: {
      Encrypt: false,
      TrustServerCertificate: true,
    },
  };

  const adminProvider = new SqlServerProvider(masterConfig);
  await adminProvider.CreateDatabase(databaseName);

  const jdbcUrl = `jdbc:sqlserver://${params.Host}:${params.Port};databaseName=${databaseName};encrypt=false;trustServerCertificate=true;loginTimeout=30`;

  return {
    DatabaseName: databaseName,
    Params: params,
    JdbcUrl: jdbcUrl,
    Drop: async () => {
      await adminProvider.DropDatabase(databaseName);
    },
  };
}
