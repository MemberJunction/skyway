---
"@memberjunction/skyway-cli": patch
---

Add drop-in support for Flyway 10+ `flyway.toml` and native `skyway.toml` configuration files, including SQL Server JDBC URL parsing (`jdbc:sqlserver://...` with Microsoft JDBC 10.2+ TLS defaults and explicit-port precedence over named instances), `[flyway].environment` selection, `${env.VAR}` resolver support in `flyway.toml`, `filesystem:` location prefix stripping, verbatim unprefixed `[flyway.placeholders]` import, and actionable errors for unsupported items (`integratedSecurity=true`, `classpath:` locations, non–SQL-Server JDBC URLs).

**Behaviour change (`${ENV_VAR}` interpolation in JSON/JS configs):** `${VAR}` references inside string values are now interpolated uniformly across JSON, JS/CJS, and TOML config files using `process.env`. Any `${VAR}` referencing an undefined environment variable now fails fast at config-load time with an error naming the missing variable instead of passing the literal `${VAR}` string through to the database driver.
