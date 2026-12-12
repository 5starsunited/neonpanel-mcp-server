import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { Construct } from 'constructs';

export class NeonpanelMcpStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Prefer default VPC to avoid IGW/VPC quotas in dev
    const vpc = ec2.Vpc.fromLookup(this, 'NeonpanelMcpVpc', { isDefault: true });
    const cluster = new ecs.Cluster(this, 'NeonpanelMcpCluster', { vpc });
    const logGroup = new logs.LogGroup(this, 'NeonpanelMcpLogs', {
      logGroupName: '/ecs/neonpanel-mcp-v2',
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Get the SSL certificates for both domains
    const mcpCertificate = acm.Certificate.fromCertificateArn(
      this,
      'McpCertificate',
      'arn:aws:acm:us-east-1:303498144074:certificate/2fee2d20-5b9c-42df-9538-a98df4867097'
    );
    
    const apiCertificate = acm.Certificate.fromCertificateArn(
      this,
      'ApiCertificate',
      'arn:aws:acm:us-east-1:303498144074:certificate/a38e88c3-526f-44c2-a76c-a5cef1222a64'
    );

    // ClickHouse Cloud bi_service credentials (created out-of-band; see clickhouse_etl repo docs).
    // Reached via PrivateLink endpoint vpce-04cd1afac96d1f27d in this VPC — the private DNS
    // hostname in CLICKHOUSE_URL only resolves inside the VPC.
    const clickhouseSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'ClickhouseSecret',
      'neonpanel-mcp/clickhouse',
    );
    // DataForSEO credentials for delivery_monitor_run_check (keys `login`, `password`).
    // Same secret the clickhouse_etl delivery monitor worker uses.
    const dataforseoSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'DataForSeoSecret',
      'delivery-monitor/dataforseo',
    );

    // Product thumbnail cache for catalog_get_product_thumbnails. Keys are
    // thumbs/{sha1(image_url)}/{size}.jpg: a changed image URL is a new key, so nothing
    // is ever invalidated. Objects expire after a year; a miss just re-makes them.
    const thumbnailBucket = new s3.Bucket(this, 'ProductThumbnailBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [{ prefix: 'thumbs/', expiration: cdk.Duration.days(365) }],
    });

    const service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'NeonpanelMcpService', {
      cluster,
      cpu: 512,
      memoryLimitMiB: 1024,
      desiredCount: 1,
      taskImageOptions: {
        image: ecs.ContainerImage.fromAsset('..', {
          file: 'Dockerfile',
          platform: Platform.LINUX_AMD64,
          // Force rebuild - Dynamic MCP capabilities v3.1.1
        }),
        containerPort: 3030,
        environment: {
          NODE_ENV: 'production',
          PORT: '3030',
          AWS_REGION: 'us-east-1',
          // libuv threadpool handles DNS getaddrinfo + crypto; default 4 lets a
          // busy Athena tool starve the ClickHouse connection's DNS lookup under
          // concurrency. 16 gives headroom for concurrent tool calls.
          UV_THREADPOOL_SIZE: '16',
          NEONPANEL_API_BASE: 'https://my.neonpanel.com',
          NEONPANEL_OPENAPI_URL: 'https://my.neonpanel.com/api/v1/openapi',
          NEONPANEL_OAUTH_ISSUER: 'https://my.neonpanel.com',
          NEONPANEL_OAUTH_JWKS_URI: 'https://my.neonpanel.com/.well-known/jwks.json',
              // Scope requested by the ChatGPT connector and advertised by this MCP server.
              NEONPANEL_OAUTH_REQUIRED_SCOPES: 'neonpanel.mcp',
          // Athena-backed planning tools (defaults match current prod mock dataset)
          ATHENA_CATALOG: 'awsdatacatalog',
          ATHENA_DATABASE: 'inventory_planning',
          // Optional: set these if you use a non-default workgroup or need an explicit results bucket.
          ATHENA_WORKGROUP: 'neonpanel-prod',
          ATHENA_LAKEHOUSE_WORKGROUP: 'neonpanel-prod',
          ATHENA_LAKEHOUSE_DATABASE: 'lh_marts',
          LAKEHOUSE_PREPARED_S3_ROOT: 's3://np-lakehouse-451729026804/prepared/lh_marts',
          // ATHENA_OUTPUT_LOCATION: 's3://your-athena-results-prefix/',
          // Optional: cross-account access (e.g. assume role in aap-prod-administrator account)
          ATHENA_ASSUME_ROLE_ARN: 'arn:aws:iam::451729026804:role/NeonpanelMcpAthenaReadRole',
          // ClickHouse-backed financial analytics. URL is the PrivateLink private DNS
          // name and resolves only inside this VPC.
          CLICKHOUSE_URL: 'https://ixux5u39tf.us-east-1.vpce.aws.clickhouse.cloud:8443',
          CLICKHOUSE_USER: 'bi_service',
          CLICKHOUSE_DATABASE: 'staging',
          THUMBNAIL_BUCKET: thumbnailBucket.bucketName,
          BUILD_VERSION: 'v3.2.0' // Canonical ClickHouse financial transaction analysis
        },
        secrets: {
          CLICKHOUSE_PASSWORD: ecs.Secret.fromSecretsManager(clickhouseSecret, 'password'),
          DATAFORSEO_LOGIN: ecs.Secret.fromSecretsManager(dataforseoSecret, 'login'),
          DATAFORSEO_PASSWORD: ecs.Secret.fromSecretsManager(dataforseoSecret, 'password'),
        },
        logDriver: ecs.LogDrivers.awsLogs({ streamPrefix: 'neonpanel-mcp', logGroup }),
      },
      publicLoadBalancer: true,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      listenerPort: 443,
      certificate: mcpCertificate,
      // Enable public IP assignment for ECR access
      assignPublicIp: true,
    });

    // Allow the service (dev account) to assume the prod role for Athena/Glue/S3 reads.
    // The prod role trust policy must allow this task role (or dev account) as principal.
    service.taskDefinition.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['sts:AssumeRole'],
        resources: ['arn:aws:iam::451729026804:role/NeonpanelMcpAthenaReadRole'],
      }),
    );

    thumbnailBucket.grantReadWrite(service.taskDefinition.taskRole, 'thumbs/*');

    // Using existing issued certificate for mcp.neonasphera.com



    service.targetGroup.configureHealthCheck({ 
      path: '/healthz', 
      healthyHttpCodes: '200',
      interval: cdk.Duration.seconds(30),
      timeout: cdk.Duration.seconds(5),
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 3
    });

    new cdk.CfnOutput(this, 'NeonpanelMcpUrl', { value: `https://${service.loadBalancer.loadBalancerDnsName}`, description: 'Base URL for NeonPanel MCP' });
    new cdk.CfnOutput(this, 'NeonpanelMcpCustomUrl', { value: 'https://mcp.neonpanel.com', description: 'Custom domain URL for NeonPanel MCP' });
  }
}
