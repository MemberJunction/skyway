import { describe, it, expect } from 'vitest';
import { ParseJdbcSqlServerUrl } from '../jdbc-url';

describe('ParseJdbcSqlServerUrl', () => {
  describe('standard URLs and authority parsing', () => {
    it('parses host, port, databaseName, encrypt, and trustServerCertificate', () => {
      const result = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://localhost:1433;databaseName=app;encrypt=true;trustServerCertificate=true'
      );
      expect(result).toEqual({
        Server: 'localhost',
        Port: 1433,
        Database: 'app',
        Options: {
          Encrypt: true,
          TrustServerCertificate: true,
        },
        Warnings: [],
      });
    });

    it('defaults port to 1433 when omitted', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://db.example.com;databaseName=app');
      expect(result).toEqual({
        Server: 'db.example.com',
        Port: 1433,
        Database: 'app',
        Warnings: [],
      });
    });

    it('parses custom port', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://db.example.com:14330;databaseName=app');
      expect(result.Server).toBe('db.example.com');
      expect(result.Port).toBe(14330);
      expect(result.Database).toBe('app');
    });

    it('handles empty property list', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://localhost');
      expect(result).toEqual({
        Server: 'localhost',
        Port: 1433,
        Warnings: [],
      });
    });

    it('handles trailing semicolon and empty segments cleanly', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://localhost:1433;databaseName=app;');
      expect(result).toEqual({
        Server: 'localhost',
        Port: 1433,
        Database: 'app',
        Warnings: [],
      });
    });

    it('appends named instance to Server', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://hostA\\SQLEXPRESS;databaseName=a');
      expect(result).toEqual({
        Server: 'hostA\\SQLEXPRESS',
        Port: 1433,
        Database: 'a',
        Warnings: [],
      });
    });

    it('drops named instance and warns when an explicit port is also specified (JDBC port precedence)', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://hostA\\SQLEXPRESS:1434;databaseName=a');
      expect(result.Server).toBe('hostA');
      expect(result.Port).toBe(1434);
      expect(result.Database).toBe('a');
      expect(result.Warnings).toHaveLength(1);
      expect(result.Warnings[0]).toContain('SQLEXPRESS');
      expect(result.Warnings[0]).toContain('1434');
    });

    it('drops named instance and warns even when the explicit port is 1433', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://hostA\\SQLEXPRESS:1433;databaseName=a');
      expect(result.Server).toBe('hostA');
      expect(result.Port).toBe(1433);
      expect(result.Warnings).toHaveLength(1);
      expect(result.Warnings[0]).toContain('SQLEXPRESS');
      expect(result.Warnings[0]).toContain('1433');
    });
  });

  describe('property parsing and mapping', () => {
    it('matches property names case-insensitively', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://h;DATABASENAME=a;EnCrYpT=false;TrustServerCertificate=FALSE');
      expect(result.Server).toBe('h');
      expect(result.Database).toBe('a');
      expect(result.Options).toEqual({
        Encrypt: false,
        TrustServerCertificate: false,
      });
      expect(result.Warnings).toEqual([]);
    });

    it('converts loginTimeout from seconds to milliseconds', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName=a;loginTimeout=30');
      expect(result.Options?.ConnectionTimeout).toBe(30000);
      expect(result.Warnings).toEqual([]);
    });

    it('maps applicationName to Options.AppName', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName=a;applicationName=MyService');
      expect(result.Options?.AppName).toBe('MyService');
      expect(result.Warnings).toEqual([]);
    });

    it('decodes URL-encoded property values', () => {
      const result = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;databaseName=my%20app;applicationName=App%20One%3BDev'
      );
      expect(result.Database).toBe('my app');
      expect(result.Options?.AppName).toBe('App One;Dev');
    });

    it('splits properties on the first equals sign only (multi-= value)', () => {
      const result = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;databaseName=db=v1;applicationName=k1=v1=v2'
      );
      expect(result.Database).toBe('db=v1');
      expect(result.Options?.AppName).toBe('k1=v1=v2');
    });

    it('accepts integratedSecurity=false without error or warning', () => {
      const result = ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName=a;integratedSecurity=false');
      expect(result.Server).toBe('h');
      expect(result.Database).toBe('a');
      expect(result.Warnings).toEqual([]);
    });

    it('collects unrecognised properties into Warnings without failing', () => {
      const result = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;databaseName=a;packetSize=4096;multiSubnetFailover=true'
      );
      expect(result.Server).toBe('h');
      expect(result.Database).toBe('a');
      expect(result.Warnings).toHaveLength(2);
      expect(result.Warnings[0]).toContain('packetSize');
      expect(result.Warnings[1]).toContain('multiSubnetFailover');
    });

    it('unwraps brace-escaped property values containing spaces and semicolons', () => {
      const spaced = ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName={my db}');
      expect(spaced.Database).toBe('my db');
      expect(spaced.Warnings).toEqual([]);

      const withSemi = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;databaseName=d;password={a;b}'
      );
      expect(withSemi.Database).toBe('d');
      expect(withSemi.Warnings).toEqual(['Ignoring unrecognised JDBC URL property "password"']);
      expect(withSemi.Warnings[0]).not.toContain('a;b');

      const mixed = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;password={a;b};databaseName={my;db};encrypt={true};loginTimeout={30}'
      );
      expect(mixed.Database).toBe('my;db');
      expect(mixed.Options).toEqual({
        Encrypt: true,
        ConnectionTimeout: 30000,
      });
      expect(mixed.Warnings).toEqual(['Ignoring unrecognised JDBC URL property "password"']);
    });

    it('unescapes doubled closing braces (}}) and preserves inner { and whitespace inside braced values', () => {
      const result = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;password={pass";{}}word};databaseName={ my {db}} name };applicationName={App; {v1}}}'
      );
      expect(result.Database).toBe(' my {db} name ');
      expect(result.Options?.AppName).toBe('App; {v1}');
      expect(result.Warnings).toEqual(['Ignoring unrecognised JDBC URL property "password"']);
    });

    it('treats braced values literally without failing on percent signs', () => {
      const result = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;password={100%valid%ZZ;ok};databaseName=d'
      );
      expect(result.Database).toBe('d');
      expect(result.Warnings).toEqual(['Ignoring unrecognised JDBC URL property "password"']);
    });
  });

  describe('error handling', () => {
    it('hard-errors on integratedSecurity=true with the design-D2 message', () => {
      expect(() =>
        ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName=a;integratedSecurity=true')
      ).toThrow(
        'flyway.url contains integratedSecurity=true. Skyway does not support Windows integrated authentication — replace with a SQL login (`user`/`password`) in `[environments.X]`, or use a SQL Server user.'
      );
    });

    it('hard-errors on integratedSecurity=TRUE case-insensitively and when brace-escaped', () => {
      expect(() =>
        ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName=a;INTEGRATEDSECURITY=TRUE')
      ).toThrow(/Windows integrated authentication/);
      expect(() =>
        ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName=a;integratedSecurity={true}')
      ).toThrow(/Windows integrated authentication/);
    });

    it('hard-errors on non-SQL-Server PostgreSQL URL', () => {
      expect(() =>
        ParseJdbcSqlServerUrl('jdbc:postgresql://h:5432/db')
      ).toThrow(/only jdbc:sqlserver:\/\//i);
    });

    it('hard-errors on MySQL and arbitrary non-JDBC URLs', () => {
      expect(() => ParseJdbcSqlServerUrl('jdbc:mysql://h:3306/db')).toThrow(/jdbc:sqlserver:\/\//i);
      expect(() => ParseJdbcSqlServerUrl('http://localhost:1433')).toThrow(/jdbc:sqlserver:\/\//i);
      expect(() => ParseJdbcSqlServerUrl('')).toThrow(/jdbc:sqlserver:\/\//i);
    });

    it.each([
      'jdbc:sqlserver://',
      'jdbc:sqlserver://;databaseName=a',
      'jdbc:sqlserver://:1433;databaseName=a',
      'jdbc:sqlserver://host:;databaseName=a',
      'jdbc:sqlserver://host:abc;databaseName=a',
      'jdbc:sqlserver://host:99999;databaseName=a',
      'jdbc:sqlserver://host:0;databaseName=a',
      'jdbc:sqlserver://\\SQLEXPRESS;databaseName=a',
      'jdbc:sqlserver://host\\;databaseName=a',
      'jdbc:sqlserver://host\\inst1\\inst2;databaseName=a',
      'jdbc:sqlserver://host/db',
    ])('hard-errors on malformed authority: %s', (url) => {
      expect(() => ParseJdbcSqlServerUrl(url)).toThrow();
    });

    it.each([
      'jdbc:sqlserver://h;notakeyvalue',
      'jdbc:sqlserver://h;=value',
      'jdbc:sqlserver://h;encrypt=maybe',
      'jdbc:sqlserver://h;trustServerCertificate=yes',
      'jdbc:sqlserver://h;loginTimeout=-5',
      'jdbc:sqlserver://h;loginTimeout=abc',
      'jdbc:sqlserver://h;databaseName=%E0%A4%A',
      'jdbc:sqlserver://h;databaseName={}',
      'jdbc:sqlserver://h;databaseName={unclosed',
      'jdbc:sqlserver://h;databaseName={my db}extra',
    ])('hard-errors on malformed property: %s', (url) => {
      expect(() => ParseJdbcSqlServerUrl(url)).toThrow();
    });

    it('rejects embedded userinfo in authority pointing to environment user/password', () => {
      expect(() =>
        ParseJdbcSqlServerUrl('jdbc:sqlserver://sa:SUPER_SECRET_PW@dbhost;databaseName=d')
      ).toThrow(/user.*password.*environments/i);
    });

    it.each([
      'jdbc:sqlserver://h;databaseName=a;user=sa;password=SUPER_SECRET_PW;encrypt=strict',
      'jdbc:sqlserver://h;user=sa;password=SUPER_SECRET_PW;notakeyvalue',
      'jdbc:sqlserver://h;password:SUPER_SECRET_PW',
      'jdbc:sqlserver://h;=SUPER_SECRET_PW',
      'jdbc:sqlserver://h;password=SUPER_SECRET_PW%ZZ',
      'jdbc:sqlserver://h;databaseName=a;password=SUPER_SECRET_PW;loginTimeout=bad',
      'jdbc:sqlserver://sa:SUPER_SECRET_PW@h:1433;databaseName=a',
      'jdbc:sqlserver://sa:SUPER_SECRET_PW@dbhost;databaseName=d',
      'jdbc:sqlserver://:SUPER_SECRET_PW@dbhost;databaseName=d',
      'jdbc:sqlserver://sa:p@ssSUPER_SECRET_PW@dbhost;databaseName=d',
      'jdbc:sqlserver://SUPER_SECRET_PW@dbhost;databaseName=d',
      'jdbc:sqlserver://sa:SUPER_SECRET_PW/slash@dbhost;databaseName=d',
      'jdbc:sqlserver://h;password={SUPER_SECRET_PW;unclosed',
      'jdbc:sqlserver://h;password={SUPER_SECRET_PW}trailing;databaseName=a',
      'jdbc:sqlserver://h;password={SUPER_SECRET_PW;a=b};encrypt=strict',
      'jdbc:postgresql://sa:SUPER_SECRET_PW@h:5432/db?password=SUPER_SECRET_PW',
    ])('never exposes embedded secrets in parse errors: %s', (url) => {
      let errorMessage = '';
      try {
        ParseJdbcSqlServerUrl(url);
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
      }
      expect(errorMessage).not.toBe('');
      expect(errorMessage).not.toContain('SUPER_SECRET_PW');
    });
  });
});
