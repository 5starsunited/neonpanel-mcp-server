import assert from 'node:assert/strict';
import { test } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import { STSClient } from '@aws-sdk/client-sts';
import { createAssumeRoleCredentialsProvider } from '../src/clients/aws-credentials';

test('S3 refreshes assumed-role credentials before they expire', async (t) => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  t.mock.method(STSClient.prototype, 'send', async () => {
    calls += 1;
    return {
      Credentials: {
        AccessKeyId: `key-${calls}`,
        SecretAccessKey: 'secret',
        SessionToken: `token-${calls}`,
        Expiration: new Date(now + 60 * 60_000),
      },
    };
  });

  const credentials = createAssumeRoleCredentialsProvider({
    region: 'us-east-1',
    roleArn: 'arn:aws:iam::123456789012:role/test',
    sessionName: 'test',
    errorCode: 'test_assume_role_failed',
  });
  const client = new S3Client({ region: 'us-east-1', credentials });
  try {
    assert.equal((await client.config.credentials()).accessKeyId, 'key-1');
    now += 30 * 60_000;
    assert.equal((await client.config.credentials()).accessKeyId, 'key-1');
    now += 26 * 60_000;
    assert.equal((await client.config.credentials()).accessKeyId, 'key-2');
    assert.equal(calls, 2);
  } finally {
    client.destroy();
  }
});

test('assumed credentials without a valid expiration or session token are rejected', async (t) => {
  let response: object = {};
  t.mock.method(STSClient.prototype, 'send', async () => response);
  const credentials = createAssumeRoleCredentialsProvider({
    region: 'us-east-1',
    roleArn: 'arn:aws:iam::123456789012:role/test',
    sessionName: 'test',
    errorCode: 'test_assume_role_failed',
  });
  assert.ok(credentials);

  for (const invalid of [
    { AccessKeyId: 'key', SecretAccessKey: 'secret', SessionToken: 'token' },
    { AccessKeyId: 'key', SecretAccessKey: 'secret', SessionToken: 'token', Expiration: new Date(NaN) },
    { AccessKeyId: 'key', SecretAccessKey: 'secret', SessionToken: 'token', Expiration: new Date(Date.now() - 1) },
    { AccessKeyId: 'key', SecretAccessKey: 'secret', Expiration: new Date(Date.now() + 60_000) },
  ]) {
    response = { Credentials: invalid };
    await assert.rejects(credentials(), { code: 'test_assume_role_failed' });
  }
});
