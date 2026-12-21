import { ListObjectVersionsCommand, PutObjectAclCommand } from '@aws-sdk/client-s3';
import { expect, it, mock } from 'bun:test';

const { privatizeGitImportCache } = require('../../../../scripts/privatizeGitImportCache.js');

class MockS3Client {
  readonly listObjectVersions = mock()
    .mockResolvedValueOnce({
      Versions: [{ Key: 'legacy-import', VersionId: 'old' }],
      IsTruncated: true,
      NextKeyMarker: 'legacy-import',
      NextVersionIdMarker: 'old',
    })
    .mockResolvedValueOnce({
      Versions: [
        { Key: 'legacy-import', VersionId: 'current' },
        { Key: 'git-v2:import', VersionId: 'null' },
      ],
      IsTruncated: false,
    });
  readonly putObjectAcl = mock((_input: object): Promise<void> => Promise.resolve());

  send(command: ListObjectVersionsCommand | PutObjectAclCommand): Promise<unknown> {
    if (command instanceof ListObjectVersionsCommand) {
      return this.listObjectVersions(command.input);
    }
    expect(command).toBeInstanceOf(PutObjectAclCommand);
    return this.putObjectAcl(command.input);
  }
}

it.each([false, true])('paginates import ACL changes with apply=%p', async (apply) => {
  const client = new MockS3Client();
  expect(await privatizeGitImportCache(client, 'imports', apply, mock())).toBe(3);
  expect(client.listObjectVersions).toHaveBeenLastCalledWith({
    Bucket: 'imports',
    KeyMarker: 'legacy-import',
    VersionIdMarker: 'old',
  });
  expect(client.putObjectAcl.mock.calls).toEqual(
    apply
      ? [
          [{ Bucket: 'imports', Key: 'legacy-import', VersionId: 'old', ACL: 'private' }],
          [{ Bucket: 'imports', Key: 'legacy-import', VersionId: 'current', ACL: 'private' }],
          [{ Bucket: 'imports', Key: 'git-v2:import', VersionId: 'null', ACL: 'private' }],
        ]
      : [],
  );
});

it('stops when an ACL change fails', async () => {
  const client = new MockS3Client();
  client.putObjectAcl.mockRejectedValueOnce(new Error('Access denied'));
  await expect(privatizeGitImportCache(client, 'imports', true, mock())).rejects.toThrow(
    'Access denied',
  );
  expect(client.listObjectVersions).toHaveBeenCalledTimes(1);
});

it('continues past pages containing only delete markers', async () => {
  const client = new MockS3Client();
  client.listObjectVersions
    .mockReset()
    .mockResolvedValueOnce({
      DeleteMarkers: [{ Key: 'removed-import', VersionId: 'deleted' }],
      IsTruncated: true,
      NextKeyMarker: 'removed-import',
      NextVersionIdMarker: 'deleted',
    })
    .mockResolvedValueOnce({ Versions: [{ Key: 'legacy-import', VersionId: 'old' }] });
  expect(await privatizeGitImportCache(client, 'imports', true, mock())).toBe(1);
  expect(client.putObjectAcl).toHaveBeenCalledTimes(1);
  expect(client.putObjectAcl).toHaveBeenCalledWith({
    Bucket: 'imports',
    Key: 'legacy-import',
    VersionId: 'old',
    ACL: 'private',
  });
});
