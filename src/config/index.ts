import { z } from 'zod';

const RawConfigSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  BUILD_VERSION: z.string().default('dev'),
  MCP_PROTOCOL_VERSION: z.string().default('2025-03-26'),
  // Lean tools/list: omit outputSchema + examples and cap description length to
  // shrink the per-turn tool-schema payload the model ingests. Set to 'false' to
  // restore the full payload if tool-selection quality regresses.
  MCP_LEAN_TOOL_LIST: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  MCP_TOOL_DESCRIPTION_MAX_CHARS: z.coerce.number().int().min(120).default(700),
  LOG_LEVEL: z.string().default('info'),
  SSE_HEARTBEAT_MS: z.coerce.number().int().min(1000).default(15000),
  SSE_MAX_CONNECTIONS: z.coerce.number().int().min(1).default(1000),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(10000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  ENABLE_STREAMABLE_TRANSPORT: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  NEONPANEL_OAUTH_ISSUER: z.string().default('https://my.neonpanel.com'),
  NEONPANEL_OAUTH_JWKS_URI: z
    .string()
    .default('https://my.neonpanel.com/.well-known/jwks.json'),
  NEONPANEL_OAUTH_EXPECTED_AUDIENCE: z.string().default('mcp://neonpanel'),
  NEONPANEL_OAUTH_REQUIRED_SCOPES: z
    .string()
    .optional()
    .transform((value) => {
      if (!value || value.trim().length === 0) {
        return []; // No required scopes by default - accept any valid token from trusted issuer
      }
      return value
        .split(/[,\s]+/)
        .map((scope) => scope.trim())
        .filter(Boolean);
    }),
  NEONPANEL_API_BASE: z.string().default('https://api.neonpanel.com'),
  NEONPANEL_OPENAPI_URL: z.string().default('https://my.neonpanel.com/api/v1/openapi'),
  OPENAPI_CACHE_TTL_MS: z.coerce.number().int().positive().default(10 * 60 * 1000),

  // Athena (optional; required only for Athena-backed tools)
  ATHENA_REGION: z.string().optional(),
  ATHENA_WORKGROUP: z.string().default('primary'),
  ATHENA_OUTPUT_LOCATION: z.string().optional(),
  ATHENA_CATALOG: z.string().default('awsdatacatalog'),
  ATHENA_DATABASE: z.string().default('inventory_planning'),
  ATHENA_LAKEHOUSE_WORKGROUP: z.string().optional(),
  ATHENA_LAKEHOUSE_DATABASE: z.string().default('lh_marts'),
  ATHENA_TABLE_INVENTORY_PLANNING_SNAPSHOT: z.string().default('inventory_planning_snapshot_iceberg'),
  // Glue database of the Brand Analytics MCP state (Iceberg, written by the brand_analytics_write_* tools).
  // DDL: athena_ddl/brand_analytics_state/.
  ATHENA_BRAND_ANALYTICS_STATE_DATABASE: z
    .string()
    .regex(/^[a-z_][a-z0-9_]*$/)
    .default('brand_analytics_iceberg'),

  // Financial accounting tables (Athena / Iceberg)
  ATHENA_FINANCIAL_ACCOUNTING_DATABASE: z.string().default('financial_accounting'),
  ATHENA_TABLE_PAYMENTS_SUMMARIES: z.string().default('amazon_payments_summaries'),
  ATHENA_TABLE_PAYMENTS_TRANSACTION_DETAILS: z.string().default('amazon_payments_transaction_details'),

  // Forecasting tables (Athena)
  ATHENA_FORECASTING_DATABASE: z.string().default('fc_forecasting_prod'),
  ATHENA_TABLE_SALES_FORECAST: z.string().default('fc_sales_forecast_iceberg'),
  ATHENA_TABLE_SALES_HISTORY: z.string().default('fc_dataset_sales_history'),
  // Write target for user/AI overrides (Iceberg). Schema must match the INSERT used by the tool.
  // Default to the primary forecast Iceberg table unless an overrides table is configured.
  ATHENA_TABLE_SALES_FORECAST_WRITES: z.string().default('fc_sales_forecast_iceberg'),
  ATHENA_ASSUME_ROLE_ARN: z.string().optional(),
  ATHENA_ASSUME_ROLE_SESSION_NAME: z.string().default('neonpanel-mcp-athena'),

  // DuckDB reads only prepared Parquet files; it never queries Iceberg tables directly.
  LAKEHOUSE_PREPARED_S3_ROOT: z.string().optional(),
  LAKEHOUSE_ASSUME_ROLE_ARN: z.string().optional(),
  LAKEHOUSE_ASSUME_ROLE_SESSION_NAME: z.string().default('neonpanel-mcp-duckdb'),
  LAKEHOUSE_DUCKDB_THREADS: z.coerce.number().int().min(1).max(4).default(1),
  LAKEHOUSE_DUCKDB_MEMORY_LIMIT: z.string().regex(/^\d+(?:MB|GB)$/i).default('512MB'),
  DUCKDB_EXTENSION_DIRECTORY: z.string().optional(),

  // ClickHouse (optional; required only for ClickHouse-backed tools).
  // Credentials live in AWS Secrets Manager (clickhouse/cloud) and are injected as env vars.
  CLICKHOUSE_URL: z.string().optional(), // e.g. https://<id>.us-east-1.aws.clickhouse.cloud:8443
  CLICKHOUSE_USER: z.string().default('bi_service'),
  CLICKHOUSE_PASSWORD: z.string().optional(),
  CLICKHOUSE_DATABASE: z.string().default('staging'),

  // Product thumbnails (catalog_get_product_thumbnails). Without a bucket the tool
  // still works, caching thumbnails in process memory only.
  THUMBNAIL_BUCKET: z.string().optional(),
  THUMBNAIL_MEMORY_CACHE_ITEMS: z.coerce.number().int().min(0).default(5000),

  // DataForSEO (optional; only delivery_monitor_run_check posts tasks from the MCP).
  // Injected from Secrets Manager delivery-monitor/dataforseo (keys login, password).
  DATAFORSEO_LOGIN: z.string().optional(),
  DATAFORSEO_PASSWORD: z.string().optional(),
  DATAFORSEO_BASE_URL: z.string().default('https://api.dataforseo.com'),
});

export type AppConfig = ReturnType<typeof buildConfig>;

function buildConfig() {
  const parsed = RawConfigSchema.parse(process.env);

  return {
    env: parsed.NODE_ENV,
    port: parsed.PORT,
    buildVersion: parsed.BUILD_VERSION,
    mcp: {
      serverName: 'neonpanel-mcp',
      protocolVersion: parsed.MCP_PROTOCOL_VERSION,
      leanToolList: parsed.MCP_LEAN_TOOL_LIST,
      toolDescriptionMaxChars: parsed.MCP_TOOL_DESCRIPTION_MAX_CHARS,
    },
    logging: {
      level: parsed.LOG_LEVEL,
    },
    http: {
      requestTimeoutMs: parsed.REQUEST_TIMEOUT_MS,
    },
    sse: {
      heartbeatMs: parsed.SSE_HEARTBEAT_MS,
      maxConnections: parsed.SSE_MAX_CONNECTIONS,
    },
    rateLimit: {
      windowMs: parsed.RATE_LIMIT_WINDOW_MS,
      max: parsed.RATE_LIMIT_MAX,
    },
    neonpanel: {
      issuer: sanitizeUrl(parsed.NEONPANEL_OAUTH_ISSUER),
      jwksUri: parsed.NEONPANEL_OAUTH_JWKS_URI,
      expectedAudience: parsed.NEONPANEL_OAUTH_EXPECTED_AUDIENCE,
      requiredScopes: parsed.NEONPANEL_OAUTH_REQUIRED_SCOPES,
      apiBaseUrl: sanitizeUrl(parsed.NEONPANEL_API_BASE),
      openApiUrl: parsed.NEONPANEL_OPENAPI_URL,
    },
    features: {
      enableStreamableTransport: parsed.ENABLE_STREAMABLE_TRANSPORT,
    },
    openApi: {
      cacheTtlMs: parsed.OPENAPI_CACHE_TTL_MS,
      localPath: 'openapi.json',
    },
    athena: {
      region: parsed.ATHENA_REGION,
      workgroup: parsed.ATHENA_WORKGROUP,
      outputLocation: parsed.ATHENA_OUTPUT_LOCATION,
      catalog: parsed.ATHENA_CATALOG,
      database: parsed.ATHENA_DATABASE,
      lakehouseWorkgroup: parsed.ATHENA_LAKEHOUSE_WORKGROUP ?? parsed.ATHENA_WORKGROUP,
      lakehouseDatabase: parsed.ATHENA_LAKEHOUSE_DATABASE,
      brandAnalyticsStateDatabase: parsed.ATHENA_BRAND_ANALYTICS_STATE_DATABASE,
      tables: {
        inventoryPlanningSnapshot: parsed.ATHENA_TABLE_INVENTORY_PLANNING_SNAPSHOT,
        financialAccountingDatabase: parsed.ATHENA_FINANCIAL_ACCOUNTING_DATABASE,
        paymentsSummaries: parsed.ATHENA_TABLE_PAYMENTS_SUMMARIES,
        paymentsTransactionDetails: parsed.ATHENA_TABLE_PAYMENTS_TRANSACTION_DETAILS,
        forecastingDatabase: parsed.ATHENA_FORECASTING_DATABASE,
        salesForecast: parsed.ATHENA_TABLE_SALES_FORECAST,
        salesHistory: parsed.ATHENA_TABLE_SALES_HISTORY,
        salesForecastWrites: parsed.ATHENA_TABLE_SALES_FORECAST_WRITES,
      },
      assumeRoleArn: parsed.ATHENA_ASSUME_ROLE_ARN,
      assumeRoleSessionName: parsed.ATHENA_ASSUME_ROLE_SESSION_NAME,
    },
    lakehouse: {
      preparedS3Root: parsed.LAKEHOUSE_PREPARED_S3_ROOT,
      region: parsed.ATHENA_REGION,
      assumeRoleArn: parsed.LAKEHOUSE_ASSUME_ROLE_ARN ?? parsed.ATHENA_ASSUME_ROLE_ARN,
      assumeRoleSessionName: parsed.LAKEHOUSE_ASSUME_ROLE_SESSION_NAME,
      duckdbThreads: parsed.LAKEHOUSE_DUCKDB_THREADS,
      duckdbMemoryLimit: parsed.LAKEHOUSE_DUCKDB_MEMORY_LIMIT,
      duckdbExtensionDirectory: parsed.DUCKDB_EXTENSION_DIRECTORY,
    },
    clickhouse: {
      url: parsed.CLICKHOUSE_URL,
      user: parsed.CLICKHOUSE_USER,
      password: parsed.CLICKHOUSE_PASSWORD,
      database: parsed.CLICKHOUSE_DATABASE,
    },
    thumbnails: {
      bucket: parsed.THUMBNAIL_BUCKET,
      memoryCacheItems: parsed.THUMBNAIL_MEMORY_CACHE_ITEMS,
    },
    dataforseo: {
      login: parsed.DATAFORSEO_LOGIN,
      password: parsed.DATAFORSEO_PASSWORD,
      baseUrl: parsed.DATAFORSEO_BASE_URL,
    },
  } as const;
}

function sanitizeUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

export const config = buildConfig();

export type NeatRequiredScopes = string[];
