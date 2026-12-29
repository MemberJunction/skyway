-- Repeatable migration referencing ${defaultSchema}
CREATE OR ALTER VIEW [${defaultSchema}].[vw_widget_summary]
AS
SELECT [id], [name], [schema_origin]
FROM [${defaultSchema}].[widgets];
