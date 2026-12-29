import { describe, it, expect } from 'vitest';
import { TranslateFlywayToml } from '../flyway-toml';

describe('TranslateFlywayToml', () => {
  describe('environment selection', () => {
    it('selects [environments.default] when [flyway].environment is absent', () => {
      const result = TranslateFlywayToml({
        environments: {
          default: {
            url: 'jdbc:sqlserver://localhost:1433;databaseName=default_db',
            user: 'sa',
            password: 'secret',
          },
          dev: {
            url: 'jdbc:sqlserver://dev-host:1433;databaseName=dev_db',
            user: 'dev_user',
            password: 'dev_password',
          },
        },
      });

      expect(result.Database?.Server).toBe('localhost');
      expect(result.Database?.Database).toBe('default_db');
      expect(result.Database?.User).toBe('sa');
      expect(result.Database?.Password).toBe('secret');
    });

    it('selects explicit environment when [flyway].environment is set', () => {
      const result = TranslateFlywayToml({
        environments: {
          dev: {
            url: 'jdbc:sqlserver://dev-host:1434;databaseName=dev_db',
            user: 'dev_user',
            password: 'dev_password',
          },
          prod: {
            url: 'jdbc:sqlserver://prod-host:1433;databaseName=prod_db',
            user: 'prod_user',
            password: 'prod_password',
          },
        },
        flyway: {
          environment: 'dev',
        },
      });

      expect(result.Database?.Server).toBe('dev-host');
      expect(result.Database?.Port).toBe(1434);
      expect(result.Database?.Database).toBe('dev_db');
      expect(result.Database?.User).toBe('dev_user');
      expect(result.Database?.Password).toBe('dev_password');
    });

    it('throws a hard error naming missing environment and listing available ones', () => {
      expect(() =>
        TranslateFlywayToml({
          environments: {
            dev: {
              url: 'jdbc:sqlserver://dev-host:1433;databaseName=dev_db',
            },
          },
          flyway: {
            environment: 'staging',
          },
        })
      ).toThrow(/staging.*dev/i);
    });

    it('throws clear error when [environments.*] block is completely missing', () => {
      expect(() =>
        TranslateFlywayToml({
          flyway: {
            defaultSchema: 'dbo',
          },
        })
      ).toThrow('flyway.toml has no `[environments.*]` block; expected at least `[environments.default]`');
    });

    it('throws clear error when [environments] is empty', () => {
      expect(() =>
        TranslateFlywayToml({
          environments: {},
          flyway: {},
        })
      ).toThrow('flyway.toml has no `[environments.*]` block; expected at least `[environments.default]`');
    });
  });

  describe('key translation', () => {
    it('translates the full kitchen-sink set of supported keys', () => {
      const warnings: string[] = [];
      const result = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://sql.internal:1435;databaseName=app_db;encrypt=true;trustServerCertificate=false;loginTimeout=45;applicationName=SkywayTest',
              user: 'app_user',
              password: 'app_password',
            },
          },
          flyway: {
            locations: ['filesystem:./migrations', './extra'],
            defaultSchema: '__mj',
            table: 'custom_history',
            baselineOnMigrate: true,
            baselineVersion: '202601010000',
            outOfOrder: true,
            placeholders: {
              defaultSchema: '__mj',
              myKey: 'myValue',
            },
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );

      expect(warnings).toEqual([]);
      expect(result).toEqual({
        Database: {
          Server: 'sql.internal',
          Port: 1435,
          Database: 'app_db',
          User: 'app_user',
          Password: 'app_password',
          Options: {
            Encrypt: true,
            TrustServerCertificate: false,
            ConnectionTimeout: 45000,
          },
        },
        Migrations: {
          Locations: ['./migrations', './extra'],
          DefaultSchema: '__mj',
          HistoryTable: 'custom_history',
          BaselineOnMigrate: true,
          BaselineVersion: '202601010000',
          OutOfOrder: true,
        },
        Placeholders: {
          defaultSchema: '__mj',
          myKey: 'myValue',
        },
      });
    });

    it('imports [flyway.placeholders] keys verbatim without flyway: prefix', () => {
      const result = TranslateFlywayToml({
        environments: {
          default: {
            url: 'jdbc:sqlserver://localhost;databaseName=app',
          },
        },
        flyway: {
          placeholders: {
            defaultSchema: 'dbo',
            customToken: 'hello',
          },
        },
      });

      expect(result.Placeholders).toEqual({
        defaultSchema: 'dbo',
        customToken: 'hello',
      });
      expect(result.Placeholders).not.toHaveProperty('flyway:defaultSchema');
    });

    it('applies JDBC 10.2+ TLS defaults (Encrypt=true, TrustServerCertificate=false) when omitted from URL', () => {
      const result = TranslateFlywayToml({
        environments: {
          default: {
            url: 'jdbc:sqlserver://prod.internal;databaseName=app',
            user: 'sa',
            password: 'secret',
          },
        },
      });

      expect(result.Database?.Options?.Encrypt).toBe(true);
      expect(result.Database?.Options?.TrustServerCertificate).toBe(false);
    });

    it('honours explicit encrypt=false and trustServerCertificate=true over JDBC defaults', () => {
      const result = TranslateFlywayToml({
        environments: {
          default: {
            url: 'jdbc:sqlserver://localhost;databaseName=app;encrypt=false;trustServerCertificate=true',
          },
        },
      });

      expect(result.Database?.Options?.Encrypt).toBe(false);
      expect(result.Database?.Options?.TrustServerCertificate).toBe(true);
    });

    it('forwards named-instance-plus-port warning and strips instance from Database.Server', () => {
      const warnings: string[] = [];
      const result = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://sql.internal\\INST1:14330;databaseName=app',
            },
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );

      expect(result.Database?.Server).toBe('sql.internal');
      expect(result.Database?.Port).toBe(14330);
      expect(warnings.some((w) => w.includes('INST1') && w.includes('14330'))).toBe(true);
    });

    it('honours JDBC serverName, portNumber, port, and instanceName properties', () => {
      const warnings: string[] = [];
      const viaPortNumber = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://prod-db;portNumber=14330;databaseName=app',
            },
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );
      expect(viaPortNumber.Database?.Server).toBe('prod-db');
      expect(viaPortNumber.Database?.Port).toBe(14330);
      expect(viaPortNumber.Database?.Database).toBe('app');
      expect(warnings).toEqual([]);

      const viaInstanceAndServerName = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://;serverName=prod-db;instanceName=SQLEXPRESS;databaseName=app',
            },
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );
      expect(viaInstanceAndServerName.Database?.Server).toBe('prod-db\\SQLEXPRESS');
      expect(viaInstanceAndServerName.Database?.Port).toBe(1433);
      expect(warnings).toEqual([]);
    });
  });

  describe('locations prefix handling', () => {
    it('strips filesystem: prefix and preserves unprefixed paths verbatim', () => {
      const result = TranslateFlywayToml({
        environments: {
          default: { url: 'jdbc:sqlserver://localhost;databaseName=app' },
        },
        flyway: {
          locations: ['filesystem:./migrations', './more', '/abs/path'],
        },
      });

      expect(result.Migrations?.Locations).toEqual(['./migrations', './more', '/abs/path']);
    });

    it('hard-errors on classpath: location prefix and suggests filesystem:', () => {
      expect(() =>
        TranslateFlywayToml({
          environments: {
            default: { url: 'jdbc:sqlserver://localhost;databaseName=app' },
          },
          flyway: {
            locations: ['classpath:db/migration'],
          },
        })
      ).toThrow(/classpath:.*filesystem:/i);
    });

    it('hard-errors on any other unrecognised location prefix', () => {
      expect(() =>
        TranslateFlywayToml({
          environments: {
            default: { url: 'jdbc:sqlserver://localhost;databaseName=app' },
          },
          flyway: {
            locations: ['s3:my-bucket/migrations'],
          },
        })
      ).toThrow(/s3:/);
    });
  });

  describe('warnings and non-fatal unknown keys', () => {
    it('warns and ignores unknown [flyway] keys like mixed and cleanDisabled', () => {
      const warnings: string[] = [];
      const result = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://localhost;databaseName=app',
            },
          },
          flyway: {
            defaultSchema: 'dbo',
            mixed: true,
            cleanDisabled: true,
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );

      expect(result.Migrations?.DefaultSchema).toBe('dbo');
      expect(warnings.some((w) => w.includes('mixed'))).toBe(true);
      expect(warnings.some((w) => w.includes('cleanDisabled'))).toBe(true);
    });

    it('emits a specific warning when [flyway].schemas is set without [flyway].defaultSchema', () => {
      const warnings: string[] = [];
      const result = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://localhost;databaseName=app',
            },
          },
          flyway: {
            schemas: ['app', 'audit'],
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );

      expect(result.Migrations?.DefaultSchema).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('[flyway].schemas');
      expect(warnings[0]).toContain('dbo');
      expect(warnings[0]).toContain('[flyway].defaultSchema = "app"');
    });

    it('emits a specific warning when [environments.<name>].schemas is set without [flyway].defaultSchema', () => {
      const warnings: string[] = [];
      const result = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://localhost;databaseName=app',
              schemas: ['app'],
            },
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );

      expect(result.Migrations?.DefaultSchema).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('[environments.default].schemas');
      expect(warnings[0]).toContain('dbo');
      expect(warnings[0]).toContain('[flyway].defaultSchema = "app"');
    });

    it('warns that multi-schema management is ignored without a dbo-fallback warning when defaultSchema is set', () => {
      const warnings: string[] = [];
      const result = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://localhost;databaseName=app',
            },
          },
          flyway: {
            schemas: ['app', 'audit'],
            defaultSchema: 'app',
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );

      expect(result.Migrations?.DefaultSchema).toBe('app');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('[flyway].schemas');
      expect(warnings[0]).toContain('[flyway].defaultSchema ("app")');
      expect(warnings[0]).not.toContain('fall back to default schema "dbo"');
    });

    it('emits a fallback warning when [flyway].schemas is empty and defaultSchema is omitted', () => {
      const warnings: string[] = [];
      const result = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://localhost;databaseName=app',
            },
          },
          flyway: {
            schemas: [],
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );

      expect(result.Migrations?.DefaultSchema).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('[flyway].schemas');
      expect(warnings[0]).toContain('dbo');
      expect(warnings[0]).toContain('[flyway].defaultSchema');
    });

    it('surfaces JDBC URL property warnings through the warning handler', () => {
      const warnings: string[] = [];
      const result = TranslateFlywayToml(
        {
          environments: {
            default: {
              url: 'jdbc:sqlserver://localhost;databaseName=app;packetSize=4096',
            },
          },
        },
        { onWarning: (msg) => warnings.push(msg) }
      );

      expect(result.Database?.Server).toBe('localhost');
      expect(result.Database?.Database).toBe('app');
      expect(warnings.some((w) => w.includes('packetSize'))).toBe(true);
    });

    it('propagates integratedSecurity=true hard error from JDBC parser', () => {
      expect(() =>
        TranslateFlywayToml({
          environments: {
            default: {
              url: 'jdbc:sqlserver://localhost;databaseName=app;integratedSecurity=true',
            },
          },
        })
      ).toThrow(
        'flyway.url contains integratedSecurity=true. Skyway does not support Windows integrated authentication — replace with a SQL login (`user`/`password`) in `[environments.X]`, or use a SQL Server user.'
      );
    });

    it('includes file context and workaround for unsupported JDBC URL schemes when auto-discovered', () => {
      let autoErr = '';
      try {
        TranslateFlywayToml(
          {
            environments: {
              default: {
                url: 'jdbc:postgresql://pguser:TOP_SECRET_PW@localhost:5432/app',
              },
            },
          },
          {
            fileName: 'flyway.toml',
            filePath: '/repo/flyway.toml',
            autoDiscovered: true,
          }
        );
      } catch (err) {
        autoErr = err instanceof Error ? err.message : String(err);
      }
      expect(autoErr).toContain('jdbc:postgresql://');
      expect(autoErr).toContain('only jdbc:sqlserver:// URLs are supported');
      expect(autoErr).toContain('auto-discovered');
      expect(autoErr).toContain('/repo/flyway.toml');
      expect(autoErr).toContain('[environments.default].url');
      expect(autoErr).toContain('skyway.json');
      expect(autoErr).toContain('--config');
      expect(autoErr).not.toContain('TOP_SECRET_PW');

      let explicitErr = '';
      try {
        TranslateFlywayToml(
          {
            environments: {
              dev: {
                url: 'jdbc:postgresql://localhost:5432/app',
              },
            },
            flyway: {
              environment: 'dev',
            },
          },
          {
            fileName: 'flyway.toml',
            filePath: '/repo/flyway.toml',
            autoDiscovered: false,
          }
        );
      } catch (err) {
        explicitErr = err instanceof Error ? err.message : String(err);
      }
      expect(explicitErr).toContain('jdbc:postgresql://');
      expect(explicitErr).toContain('only jdbc:sqlserver:// URLs are supported');
      expect(explicitErr).toContain('/repo/flyway.toml');
      expect(explicitErr).toContain('[environments.dev].url');
      expect(explicitErr).not.toContain('auto-discovered');
    });
  });
});
