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

  describe('connection target properties (serverName, portNumber, port, instanceName)', () => {
    it('maps portNumber and port properties to Port without warnings', () => {
      const viaPortNumber = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://prod-db;portNumber=14330;databaseName=a'
      );
      expect(viaPortNumber).toEqual({
        Server: 'prod-db',
        Port: 14330,
        Database: 'a',
        Warnings: [],
      });

      const viaPortAlias = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://prod-db;port=14331;databaseName=a'
      );
      expect(viaPortAlias).toEqual({
        Server: 'prod-db',
        Port: 14331,
        Database: 'a',
        Warnings: [],
      });
    });

    it('maps instanceName property onto Server when no explicit port is provided', () => {
      const result = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://prod-db;instanceName=SQLEXPRESS;databaseName=a'
      );
      expect(result).toEqual({
        Server: 'prod-db\\SQLEXPRESS',
        Port: 1433,
        Database: 'a',
        Warnings: [],
      });
    });

    it('maps serverName property when authority is omitted', () => {
      const result = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://;serverName=prod-db;portNumber=14330;databaseName=a'
      );
      expect(result).toEqual({
        Server: 'prod-db',
        Port: 14330,
        Database: 'a',
        Warnings: [],
      });

      const withInstance = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://;serverName=prod-db;instanceName=SQLEXPRESS;databaseName=a'
      );
      expect(withInstance).toEqual({
        Server: 'prod-db\\SQLEXPRESS',
        Port: 1433,
        Database: 'a',
        Warnings: [],
      });
    });

    it('supports IPv6 addresses in serverName property (bracketed and unbracketed)', () => {
      const bracketed = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://;serverName=[::1];portNumber=14330;databaseName=a'
      );
      expect(bracketed.Server).toBe('::1');
      expect(bracketed.Port).toBe(14330);

      const unbracketed = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://;serverName=2001:db8::1;port=14331;databaseName=a'
      );
      expect(unbracketed.Server).toBe('2001:db8::1');
      expect(unbracketed.Port).toBe(14331);
    });

    it('lets later target properties override authority components (last wins, matching mssql-jdbc)', () => {
      const overrideAll = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://old-db:1433;serverName=new-db;portNumber=14330;databaseName=a'
      );
      expect(overrideAll).toEqual({
        Server: 'new-db',
        Port: 14330,
        Database: 'a',
        Warnings: [],
      });

      const overrideHostKeepInstance = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://old-db\\INST1;serverName=new-db;databaseName=a'
      );
      expect(overrideHostKeepInstance).toEqual({
        Server: 'new-db\\INST1',
        Port: 1433,
        Database: 'a',
        Warnings: [],
      });

      const overrideInstance = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://prod-db\\INST1;instanceName=INST2;databaseName=a'
      );
      expect(overrideInstance).toEqual({
        Server: 'prod-db\\INST2',
        Port: 1433,
        Database: 'a',
        Warnings: [],
      });

      const portOverridesPortNumber = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://prod-db;portNumber=14330;port=14331;databaseName=a'
      );
      expect(portOverridesPortNumber.Port).toBe(14331);
    });

    it('applies explicit port precedence over instanceName regardless of authority vs property placement', () => {
      const cases = [
        'jdbc:sqlserver://prod-db\\SQLEXPRESS;portNumber=14330;databaseName=a',
        'jdbc:sqlserver://prod-db\\SQLEXPRESS;port=14330;databaseName=a',
        'jdbc:sqlserver://prod-db:14330;instanceName=SQLEXPRESS;databaseName=a',
        'jdbc:sqlserver://prod-db;instanceName=SQLEXPRESS;portNumber=14330;databaseName=a',
        'jdbc:sqlserver://prod-db;portNumber=14330;instanceName=SQLEXPRESS;databaseName=a',
        'jdbc:sqlserver://;serverName=prod-db;instanceName=SQLEXPRESS;portNumber=14330;databaseName=a',
      ];
      for (const url of cases) {
        const result = ParseJdbcSqlServerUrl(url);
        expect(result.Server).toBe('prod-db');
        expect(result.Port).toBe(14330);
        expect(result.Database).toBe('a');
        expect(result.Warnings).toHaveLength(1);
        expect(result.Warnings[0]).toContain('SQLEXPRESS');
        expect(result.Warnings[0]).toContain('14330');
      }

      // Even explicit port 1433 takes precedence over instanceName
      const explicitDefaultPort = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://prod-db\\SQLEXPRESS;portNumber=1433;databaseName=a'
      );
      expect(explicitDefaultPort.Server).toBe('prod-db');
      expect(explicitDefaultPort.Port).toBe(1433);
      expect(explicitDefaultPort.Warnings).toHaveLength(1);
      expect(explicitDefaultPort.Warnings[0]).toContain('SQLEXPRESS');
      expect(explicitDefaultPort.Warnings[0]).toContain('1433');
    });

    it('matches target property names case-insensitively and supports brace-escaped values', () => {
      const result = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://;SERVERNAME={prod-db};PORTNUMBER={14330};DATABASENAME=a'
      );
      expect(result).toEqual({
        Server: 'prod-db',
        Port: 14330,
        Database: 'a',
        Warnings: [],
      });

      const withInstance = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://;ServerName={prod-db};InstanceName={SQLEXPRESS};DatabaseName=a'
      );
      expect(withInstance).toEqual({
        Server: 'prod-db\\SQLEXPRESS',
        Port: 1433,
        Database: 'a',
        Warnings: [],
      });
    });

    it.each([
      'jdbc:sqlserver://;serverName=;databaseName=a',
      'jdbc:sqlserver://prod-db;serverName=;databaseName=a',
      'jdbc:sqlserver://;serverName={};databaseName=a',
      'jdbc:sqlserver://prod-db;serverName=prod-db\\SQLEXPRESS;databaseName=a',
      'jdbc:sqlserver://;serverName=prod-db\\SQLEXPRESS;databaseName=a',
      'jdbc:sqlserver://prod-db;serverName=prod-db:14330;databaseName=a',
      'jdbc:sqlserver://;serverName=prod-db:14330;databaseName=a',
      'jdbc:sqlserver://;serverName=prod-db/path;databaseName=a',
      'jdbc:sqlserver://;serverName={prod db};databaseName=a',
      'jdbc:sqlserver://;serverName=[::1;databaseName=a',
      'jdbc:sqlserver://;serverName=[::1]:1433;databaseName=a',
      'jdbc:sqlserver://;serverName=sa:pw@prod-db;databaseName=a',
      'jdbc:sqlserver://prod-db;serverName=sa:pw@other-db;databaseName=a',
      'jdbc:sqlserver://prod-db;portNumber=;databaseName=a',
      'jdbc:sqlserver://prod-db;portNumber=abc;databaseName=a',
      'jdbc:sqlserver://prod-db;portNumber=0;databaseName=a',
      'jdbc:sqlserver://prod-db;portNumber=70000;databaseName=a',
      'jdbc:sqlserver://prod-db;port=0;databaseName=a',
      'jdbc:sqlserver://prod-db;port=notaport;databaseName=a',
      'jdbc:sqlserver://prod-db;instanceName=;databaseName=a',
      'jdbc:sqlserver://prod-db;instanceName={};databaseName=a',
      'jdbc:sqlserver://prod-db;instanceName=inst1\\inst2;databaseName=a',
      'jdbc:sqlserver://prod-db;instanceName=inst:1433;databaseName=a',
      'jdbc:sqlserver://prod-db;instanceName={my inst};databaseName=a',
    ])('hard-errors on malformed target property: %s', (url) => {
      expect(() => ParseJdbcSqlServerUrl(url)).toThrow();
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

    it('treats loginTimeout=0 as unset (default timeout) matching Microsoft JDBC driver', () => {
      const zeroOnly = ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName=a;loginTimeout=0');
      expect(zeroOnly.Options).toBeUndefined();
      expect(zeroOnly.Warnings).toEqual([]);

      const bracedZero = ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName=a;loginTimeout={0}');
      expect(bracedZero.Options).toBeUndefined();

      const decimalZero = ParseJdbcSqlServerUrl('jdbc:sqlserver://h;databaseName=a;loginTimeout=0.0');
      expect(decimalZero.Options).toBeUndefined();

      const withOtherOpts = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;databaseName=a;encrypt=true;loginTimeout=0'
      );
      expect(withOtherOpts.Options).toEqual({ Encrypt: true });
      expect(withOtherOpts.Options?.ConnectionTimeout).toBeUndefined();

      // Last-wins: loginTimeout=0 overrides an earlier explicit timeout back to default (unset)
      const overrideToDefault = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;databaseName=a;loginTimeout=30;loginTimeout=0'
      );
      expect(overrideToDefault.Options).toBeUndefined();

      // Last-wins: positive loginTimeout overrides an earlier 0
      const overrideToExplicit = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;databaseName=a;loginTimeout=0;loginTimeout=15'
      );
      expect(overrideToExplicit.Options).toEqual({ ConnectionTimeout: 15000 });

      // Sub-millisecond positive value clamps to 1 ms instead of collapsing to 0 ms
      const tinyPositive = ParseJdbcSqlServerUrl(
        'jdbc:sqlserver://h;databaseName=a;loginTimeout=0.0001'
      );
      expect(tinyPositive.Options).toEqual({ ConnectionTimeout: 1 });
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
      'jdbc:sqlserver://;serverName=sa:SUPER_SECRET_PW@dbhost;databaseName=a',
      'jdbc:sqlserver://;password=SUPER_SECRET_PW;portNumber=bad;databaseName=a',
      'jdbc:sqlserver://;password=SUPER_SECRET_PW;instanceName=bad\\inst;databaseName=a',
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
