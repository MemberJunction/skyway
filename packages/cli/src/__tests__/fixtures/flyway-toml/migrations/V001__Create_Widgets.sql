-- Versioned migration exercising both unprefixed ${defaultSchema} and built-in ${flyway:defaultSchema}
CREATE TABLE [${defaultSchema}].[widgets] (
    [id] INT IDENTITY(1,1) PRIMARY KEY,
    [name] NVARCHAR(100) NOT NULL,
    [schema_origin] NVARCHAR(100) NOT NULL DEFAULT N'${flyway:defaultSchema}'
);
