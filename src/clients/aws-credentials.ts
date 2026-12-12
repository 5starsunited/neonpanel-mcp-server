import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@aws-sdk/types';
import { AppError } from '../lib/errors';

export function createAssumeRoleCredentialsProvider(options: {
  region: string;
  roleArn?: string;
  sessionName: string;
  errorCode: string;
}): AwsCredentialIdentityProvider | undefined {
  if (!options.roleArn?.trim()) return undefined;

  const sts = new STSClient({ region: options.region });
  let cached: { credentials: AwsCredentialIdentity; expiresAt: number } | undefined;

  return async (): Promise<AwsCredentialIdentity> => {
    const now = Date.now();
    if (cached && now < cached.expiresAt - 5 * 60_000) {
      return cached.credentials;
    }

    const assumed = await sts.send(
      new AssumeRoleCommand({
        RoleArn: options.roleArn,
        RoleSessionName: options.sessionName,
      }),
    );
    const credentials = assumed.Credentials;
    if (!credentials?.AccessKeyId || !credentials.SecretAccessKey) {
      throw new AppError('Failed to assume the configured AWS read role.', {
        status: 502,
        code: options.errorCode,
        details: { roleArn: options.roleArn },
      });
    }

    cached = {
      credentials: {
        accessKeyId: credentials.AccessKeyId,
        secretAccessKey: credentials.SecretAccessKey,
        sessionToken: credentials.SessionToken,
      },
      expiresAt: credentials.Expiration
        ? new Date(credentials.Expiration).getTime()
        : now + 60 * 60_000,
    };

    return cached.credentials;
  };
}
