-- Baseline migration exercising unprefixed placeholders (${defaultSchema} and ${myKey})
CREATE TABLE [${defaultSchema}].[app_meta] (
    [id] INT IDENTITY(1,1) PRIMARY KEY,
    [meta_key] NVARCHAR(100) NOT NULL,
    [meta_value] NVARCHAR(200) NOT NULL
);
GO
INSERT INTO [${defaultSchema}].[app_meta] ([meta_key], [meta_value])
VALUES (N'source', N'${myKey}');
