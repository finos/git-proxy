/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { afterEach, describe, it, beforeEach, expect, vi, type Mock } from 'vitest';
import { deflateSync } from 'zlib';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';

import {
  exec,
  getCommitData,
  getContents,
  getPackMeta,
  getTagData,
  isValidGitObjectId,
} from '../src/proxy/processors/pre-processor/parsePush';
import { parsePacketLines } from '../src/proxy/processors/pktLineParser';

import { EMPTY_COMMIT_HASH, FLUSH_PACKET, PACK_SIGNATURE } from '../src/proxy/constants';
import { CommitContent } from '../src/proxy/processors/types';
import { Action, RequestType, buildPushId } from '../src/proxy/actions/Action';
import { pushWasApproved } from '../src/proxy/processors/push-action/checkIfWaitingAuth';
import { Request } from 'express';
import { Step } from '../src/proxy/actions/Step';

/**
 * Creates a simplified sample PACK buffer for testing.
 * @param {number} numEntries - Number of entries in the PACK file.
 * @param {string} commitContent - Content of the commit object.
 * @param {number} type - Type of the object (1 for commit).
 * @return {Buffer} - The generated PACK buffer.
 */
function createSamplePackBuffer(
  numEntries = 1,
  commitContent = 'tree 123\nparent 456\nauthor A <a@a> 123 +0000\ncommitter C <c@c> 456 +0000\n\nmessage',
  type = 1,
) {
  const header = Buffer.alloc(12);
  header.write(PACK_SIGNATURE, 0, 4, 'utf-8'); // Signature
  header.writeUInt32BE(2, 4); // Version
  header.writeUInt32BE(numEntries, 8); // Number of entries

  const originalContent = Buffer.from(commitContent, 'utf8');
  const compressedContent = deflateSync(originalContent); // actual zlib for setup
  const objectHeader = encodeGitObjectHeader(type, originalContent.length);

  // Combine parts and append checksum
  const packContent = Buffer.concat([objectHeader, compressedContent]);

  const fullPackWithoutChecksum = Buffer.concat([header, packContent]);

  // Compute SHA-1 checksum of the full pack content (excluding checksum)
  const checksum = createHash('sha1').update(fullPackWithoutChecksum).digest();

  return Buffer.concat([fullPackWithoutChecksum, checksum]);
}

const TEST_MULTI_OBJ_COMMIT_CONTENT = [
  {
    type: 1,
    content:
      'tree 163a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e\nparent 5be75c8610b0fcafcca6a777471ba281ff98564f\nauthor AAAAAAAAAA <aaaaaaaaa@bbbbbbbb.com> 1756487408 +0100\ncommitter CCCCCCCCCCC <ccccccccc@cccccccc.com> 1756487404 +0100\n\nFirst Non-trivial commit message used in testing decompression of encoded objects in git PACK files.\n',
    message:
      'First Non-trivial commit message used in testing decompression of encoded objects in git PACK files.\n',
    tree: '163a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e',
    parent: '5be75c8610b0fcafcca6a777471ba281ff98564f',
    author: 'AAAAAAAAAA',
    authorEmail: 'aaaaaaaaa@bbbbbbbb.com',
    committer: 'CCCCCCCCCCC',
    committerEmail: 'ccccccccc@cccccccc.com',
    commitTimestamp: '1756487404',
  },
  {
    type: 1,
    content:
      'tree 263a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e\nparent 6be75c8610b0fcafcca6a777471ba281ff98564f\nauthor AAAAAAAAAA <aaaaaaaaa@bbbbbbbb.com> 1756487407 +0100\ncommitter CCCCCCCCCCC <ccccccccc@cccccccc.com> 1756487403 +0100\n\nSecond Non-trivial commit message used in testing decompression of encoded objects in git PACK files.',
    message:
      'Second Non-trivial commit message used in testing decompression of encoded objects in git PACK files.',
    tree: '263a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e',
    parent: '6be75c8610b0fcafcca6a777471ba281ff98564f',
    author: 'AAAAAAAAAA',
    authorEmail: 'aaaaaaaaa@bbbbbbbb.com',
    committer: 'CCCCCCCCCCC',
    committerEmail: 'ccccccccc@cccccccc.com',
    commitTimestamp: '1756487403',
  },
  {
    type: 1,
    content:
      'tree 363a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e\nparent 7be75c8610b0fcafcca6a777471ba281ff98564f\nauthor AAAAAAAAAA <aaaaaaaaa@bbbbbbbb.com> 1756487406 +0100\ncommitter CCCCCCCCCCC <ccccccccc@cccccccc.com> 1756487402 +0100\n\nThird Non-trivial commit message used in testing decompression of encoded objects in git PACK files.',
    message:
      'Third Non-trivial commit message used in testing decompression of encoded objects in git PACK files.',
    tree: '363a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e',
    parent: '7be75c8610b0fcafcca6a777471ba281ff98564f',
    author: 'AAAAAAAAAA',
    authorEmail: 'aaaaaaaaa@bbbbbbbb.com',
    committer: 'CCCCCCCCCCC',
    committerEmail: 'ccccccccc@cccccccc.com',
    commitTimestamp: '1756487402',
  },
  {
    type: 1,
    content:
      'tree 463a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e\nparent 8be75c8610b0fcafcca6a777471ba281ff98564f\nauthor AAAAAAAAAA <aaaaaaaaa@bbbbbbbb.com> 1756487405 +0100\ncommitter CCCCCCCCCCC <ccccccccc@cccccccc.com> 1756487401 +0100\n\nFourth Non-trivial commit message used in testing decompression of encoded objects in git PACK files.',
    message:
      'Fourth Non-trivial commit message used in testing decompression of encoded objects in git PACK files.',
    tree: '463a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e',
    parent: '8be75c8610b0fcafcca6a777471ba281ff98564f',
    author: 'AAAAAAAAAA',
    authorEmail: 'aaaaaaaaa@bbbbbbbb.com',
    committer: 'CCCCCCCCCCC',
    committerEmail: 'ccccccccc@cccccccc.com',
    commitTimestamp: '1756487401',
  },
  {
    type: 7,
    baseSha: '22d2d1c780390f079532a4851f773324692c0af5',
    content: 'not really a ref_delta',
    message: 'not really a ref_delta',
  },
  { type: 3, content: 'not really a blob\n', message: 'not really a blob\n' },
  // TODO: update this with a more realistic example
  { type: 2, content: 'not really a tree\n', message: 'not really a tree\n' },
  {
    type: 4,
    content:
      'object 1234567890abcdef1234567890abcdef12345678\ntype commit\ntag test-tag\ntagger Test Tagger <tagger@example.com> 1756487400 +0100\n\nTest tag message',
    message: 'Test tag message',
  },
  {
    type: 6,
    baseOffset: 997,
    content: 'not really an ofs_delta',
    message: 'not really an ofs_delta',
  },
  {
    // included to check that we've handled the ofs_delta and ref_delta entries correctly
    type: 1,
    content:
      'tree 863a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e\nparent 5be75c8610b0fcafcca6a777471ba281ff98564f\nauthor AAAAAAAAAA <aaaaaaaaa@bbbbbbbb.com> 1756487408 +0100\ncommitter CCCCCCCCCCC <ccccccccc@cccccccc.com> 1756487490 +0100\n\nLast Non-trivial commit message used in testing decompression of encoded objects in git PACK files.\n',
    message:
      'Last Non-trivial commit message used in testing decompression of encoded objects in git PACK files.\n',
    tree: '863a9d7fcb53daae8f2f26b5aa865a5dbf4dab3e',
    parent: '5be75c8610b0fcafcca6a777471ba281ff98564f',
    author: 'AAAAAAAAAA',
    authorEmail: 'aaaaaaaaa@bbbbbbbb.com',
    committer: 'CCCCCCCCCCC',
    committerEmail: 'ccccccccc@cccccccc.com',
    commitTimestamp: '1756487490',
  },
];

const BASE_COMMIT_CONTENT: CommitContent = {
  item: 0,
  type: 1,
  typeName: 'commit',
  size: 0,
  baseSha: null,
  baseOffset: null,
  content: 'tree 123\nparent 456\nauthor A <a@a> 123 +0000\ncommitter C <c@c> 456 +0000\n\nmessage',
};

/** Creates a multi-object sample PACK buffer for testing PACK file decompression.
 * Creates a relatively large example as decompression steps involve variable length
 * headers depending on content and size.
 * @return {Buffer} - The generated PACK buffer.
 */
function createMultiObjectSamplePackBuffer() {
  const numEntries = TEST_MULTI_OBJ_COMMIT_CONTENT.length;

  const header = Buffer.alloc(12);
  header.write(PACK_SIGNATURE, 0, 4, 'utf-8'); // Signature
  header.writeUInt32BE(2, 4); // Version
  header.writeUInt32BE(numEntries, 8); // Number of entries

  const packContents: Buffer[] = [];
  for (let i = 0; i < numEntries; i++) {
    const commitContent = TEST_MULTI_OBJ_COMMIT_CONTENT[i];
    const originalContent = Buffer.from(commitContent.content, 'utf8');
    const compressedContent = deflateSync(originalContent);
    let objectHeader;
    if (commitContent.type == 7) {
      // ref_delta
      objectHeader = encodeGitObjectHeader(commitContent.type, originalContent.length, {
        baseSha: Buffer.from(commitContent.baseSha as string, 'hex'),
      });
    } else if (commitContent.type == 6) {
      // ofs_delta
      objectHeader = encodeGitObjectHeader(commitContent.type, originalContent.length, {
        baseOffset: commitContent.baseOffset,
      });
    } else {
      // all other types
      objectHeader = encodeGitObjectHeader(commitContent.type, originalContent.length);
    }

    packContents.push(Buffer.concat([objectHeader, compressedContent]));
  }

  const packContent = Buffer.concat(packContents);
  const fullPackWithoutChecksum = Buffer.concat([header, packContent]);

  // Compute SHA-1 checksum of the full pack content (excluding checksum)
  const checksum = createHash('sha1').update(fullPackWithoutChecksum).digest();

  return Buffer.concat([fullPackWithoutChecksum, checksum]);
}

/**
 * Encode distance in an ofs_delta git object header.
 * @param {number} distance
 * @return {Buffer} encoded distance bytes.
 */

/** Encodes an ofs_delta offset for a type 6 g9it object header.
 * @param {number} distance The offset value to encode.
 * @return {Buffer} The encoded buffer.
 */
const encodeOfsDeltaOffset = (distance: number) => {
  // this encoding differs from the little endian size encoding
  // its a big endian 7-bit encoding, with odd handling of the continuation bit
  let val = distance;
  const bytes = [val & 0x7f];

  while ((val >>= 7)) {
    bytes.unshift((--val & 0x7f) | 0x80); // Set continuation bit
  }

  return Buffer.from(bytes);
};

/**
 * Encodes Git object headers used in PACK files, for testing.
 * @param {number} type - Git object type (1–4 for base types, 6 for ofs_delta, 7 for ref_delta).
 * @param {number} size - Uncompressed object size in bytes.
 * @param {object} [options] - Optional metadata for delta types.
 * @param {number} [options.baseOffset] - Offset for ofs_delta.
 * @param {Buffer} [options.baseSha] - SHA-1 hash for ref_delta (20 bytes).
 * @return {Buffer} - Encoded header buffer.
 */
function encodeGitObjectHeader(
  type: number,
  size: number,
  options: { baseOffset?: number; baseSha?: Buffer } = {},
) {
  const headerBytes: number[] = [];

  // First byte: type (3 bits), size (lower 4 bits), continuation bit
  const firstSizeBits = size & 0x0f;
  size >>= 4;

  let byte = (type << 4) | firstSizeBits;
  if (size > 0) byte |= 0x80;
  headerBytes.push(byte);

  // Remaining size bytes: 7 bits per byte, continuation bit
  while (size > 0) {
    let nextByte = size & 0x7f;
    size >>= 7;
    if (size > 0) nextByte |= 0x80;
    headerBytes.push(nextByte);
  }

  // Handle delta metadata
  if (type === 6) {
    // OFS_DELTA: encode base offset as variable-length
    if (typeof options.baseOffset !== 'number') {
      throw new Error('ofs_delta requires baseOffset');
    }
    const offsetBytes = encodeOfsDeltaOffset(options.baseOffset);
    headerBytes.push(...offsetBytes);
  } else if (type === 7) {
    // REF_DELTA: append 20-byte SHA-1
    if (!Buffer.isBuffer(options.baseSha)) {
      throw new Error('ref_delta requires a baseSha as a buffer');
    }
    if (options.baseSha.length !== 20) {
      throw new Error(
        `ref_delta requires a 20-byte Buffer representing the baseSha, yours was length ${options.baseSha.length}}`,
      );
    }
    headerBytes.push(...options.baseSha);
  }

  return Buffer.from(headerBytes);
}

/**
 * Creates a packet line buffer from an array of lines.
 * Each line is prefixed with its length in hex format, and the last line is a flush packet.
 * @param {string[]} lines - Array of lines to be included in the buffer.
 * @return {Buffer} - The generated buffer containing the packet lines.
 */
function createPacketLineBuffer(lines: string[]) {
  let buffer = Buffer.alloc(0);
  lines.forEach((line) => {
    const lengthInHex = (line.length + 4).toString(16).padStart(4, '0');
    buffer = Buffer.concat([buffer, Buffer.from(lengthInHex, 'ascii'), Buffer.from(line, 'ascii')]);
  });
  buffer = Buffer.concat([buffer, Buffer.from(FLUSH_PACKET, 'ascii')]);

  return buffer;
}

/**
 * Creates an empty PACK buffer for testing.
 * @return {Buffer} - The generated buffer containing the PACK header and checksum.
 */
function createEmptyPackBuffer() {
  const header = Buffer.alloc(12);
  header.write(PACK_SIGNATURE, 0, 4, 'utf-8'); // signature
  header.writeUInt32BE(2, 4); // version
  header.writeUInt32BE(0, 8); // number of entries

  const checksum = Buffer.alloc(20); // fake checksum (all zeros)
  return Buffer.concat([header, checksum]);
}

/**
 * Creates a PACK buffer containing a single tag object for testing.
 * @param {string} tagContent - Content of the tag object.
 * @return {Buffer} - The generated PACK buffer.
 */
function createSampleTagPackBuffer(
  tagContent = 'object 1234567890abcdef1234567890abcdef12345678\ntype commit\ntag v1.0.0\ntagger Test Tagger <tagger@example.com> 1234567890 +0000\n\nTag message',
): Buffer {
  const header = Buffer.alloc(12);
  header.write(PACK_SIGNATURE, 0, 4, 'utf-8');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(1, 8);

  const originalContent = Buffer.from(tagContent, 'utf8');
  const compressedContent = deflateSync(originalContent);
  const objectHeader = encodeGitObjectHeader(4, originalContent.length); // type 4 = tag

  const packContent = Buffer.concat([objectHeader, compressedContent]);
  const fullPackWithoutChecksum = Buffer.concat([header, packContent]);
  const checksum = createHash('sha1').update(fullPackWithoutChecksum).digest();
  return Buffer.concat([fullPackWithoutChecksum, checksum]);
}

function createMultiTagPackBuffer(tagContents: string[], type = 4): Buffer {
  const header = Buffer.alloc(12);
  header.write(PACK_SIGNATURE, 0, 4, 'utf-8');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(tagContents.length, 8);

  const objects = tagContents.map((content) => {
    const original = Buffer.from(content, 'utf8');
    const compressed = deflateSync(original);
    const objHeader = encodeGitObjectHeader(type, original.length);
    return Buffer.concat([objHeader, compressed]);
  });

  const fullPackWithoutChecksum = Buffer.concat([header, ...objects]);
  const checksum = createHash('sha1').update(fullPackWithoutChecksum).digest();
  return Buffer.concat([fullPackWithoutChecksum, checksum]);
}

describe('parsePackFile', () => {
  let action: any;
  let req: Request;

  beforeEach(() => {
    // Mock Action and Step and spy on methods
    action = {
      actionType: null,
      branch: null,
      tags: null,
      tagData: [],
      commitFrom: null,
      commitTo: null,
      commitData: [],
      user: null,
      userEmail: null,
      steps: [],
      addStep: vi.fn(function (this: Action, step: Step) {
        this.steps.push(step);
      }),
      setCommit: vi.fn(function (this: Action, from: string, to: string) {
        this.commitFrom = from;
        this.commitTo = to;
      }),
    };

    req = {
      body: null,
    } as Request;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('parsePush.getContents', () => {
    it('should retrieve all object data from a multiple object push', async () => {
      const packBuffer = createMultiObjectSamplePackBuffer();
      const [packMeta, contentBuffer] = getPackMeta(packBuffer);
      expect(packMeta.entries).toBe(TEST_MULTI_OBJ_COMMIT_CONTENT.length);

      const gitObjects = await getContents(contentBuffer, TEST_MULTI_OBJ_COMMIT_CONTENT.length);

      expect(gitObjects.length).toBe(TEST_MULTI_OBJ_COMMIT_CONTENT.length);

      for (let index = 0; index < TEST_MULTI_OBJ_COMMIT_CONTENT.length; index++) {
        const expected = TEST_MULTI_OBJ_COMMIT_CONTENT[index];
        const actual = gitObjects[index];

        expect(actual.type).toBe(expected.type);
        expect(actual.content).toBe(expected.content);

        // type 6 ofs_delta
        if (expected.baseOffset) {
          expect(actual.baseOffset).toBe(expected.baseOffset);
        }
        // type t ref_delta
        if (expected.baseSha) {
          expect(actual.baseSha).toBe(expected.baseSha);
        }
      }
    }, 20000);

    it("should throw an error if the pack file can't be parsed", async () => {
      const packBuffer = createMultiObjectSamplePackBuffer();
      const [, contentBuffer] = getPackMeta(packBuffer);

      // break the content buffer so it won't parse
      const brokenContentBuffer = contentBuffer.subarray(2);

      await expect(
        getContents(brokenContentBuffer, TEST_MULTI_OBJ_COMMIT_CONTENT.length),
      ).rejects.toThrowError(/Error during/);
    });

    it('should find where each object ends when large objects follow each other', async () => {
      const contents = [randomBytes(1024 * 1024), Buffer.alloc(0), randomBytes(1024 * 1024)].map(
        (bytes) => bytes.toString('base64'),
      );
      const objects = contents.flatMap((content) => [
        encodeGitObjectHeader(3, content.length),
        deflateSync(content),
      ]);

      const entries = await getContents(Buffer.concat([...objects, Buffer.alloc(20)]), 3);

      expect(entries.map((entry) => entry.content)).toEqual(contents);
    });

    it('should reject a PACK object with a truncated zlib stream', async () => {
      const content = randomBytes(1024).toString('hex');
      const truncated = deflateSync(content).subarray(0, -8);

      await expect(
        getContents(Buffer.concat([encodeGitObjectHeader(3, content.length), truncated]), 1),
      ).rejects.toThrowError(/Error during inflation/);
    });

    it('should reject a PACK object with excessive decompression amplification', async () => {
      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        'author Test <test@example.com> 1234567890 +0000\n' +
        'committer Test <test@example.com> 1234567890 +0000\n\n' +
        'A'.repeat(128 * 1024);
      const packBuffer = createSamplePackBuffer(1, commitContent);
      const [, contentBuffer] = getPackMeta(packBuffer);

      await expect(getContents(contentBuffer, 1)).rejects.toThrowError(
        /decompressed size exceeds the safety limit/,
      );
    });

    it('should reject a PACK object that inflates past its declared size', async () => {
      const inflated = 'A'.repeat(2048);
      const compressed = deflateSync(Buffer.from(inflated, 'utf8'));
      const lyingHeader = encodeGitObjectHeader(1, 16);
      const packHeader = Buffer.alloc(12);
      packHeader.write(PACK_SIGNATURE, 0, 4, 'utf-8');
      packHeader.writeUInt32BE(2, 4);
      packHeader.writeUInt32BE(1, 8);
      const packWithoutChecksum = Buffer.concat([packHeader, lyingHeader, compressed]);
      const checksum = createHash('sha1').update(packWithoutChecksum).digest();
      const [, contentBuffer] = getPackMeta(Buffer.concat([packWithoutChecksum, checksum]));

      await expect(getContents(contentBuffer, 1)).rejects.toThrowError(
        /exceeds its declared size|does not match its declared size|Error during inflation/,
      );
    });

    it('should reject a PACK whose header declares too many objects', async () => {
      const packBuffer = createSamplePackBuffer(100_001);
      const [packMeta, contentBuffer] = getPackMeta(packBuffer);

      expect(packMeta.entries).toBe(100_001);
      await expect(getContents(contentBuffer, packMeta.entries)).rejects.toThrowError(
        /object count exceeds the safety limit/,
      );
    });

    it('should reject extra PACK objects beyond the configured object limit', async () => {
      const packBuffer = createMultiObjectSamplePackBuffer();
      const [, contentBuffer] = getPackMeta(packBuffer);

      await expect(getContents(contentBuffer, 1, { maxPackObjects: 2 })).rejects.toThrowError(
        /object count exceeds the safety limit/,
      );
    });

    it('should reject a PACK whose declared object count exceeds maxPackObjects', async () => {
      const packBuffer = createSamplePackBuffer();
      const [, contentBuffer] = getPackMeta(packBuffer);

      await expect(getContents(contentBuffer, 3, { maxPackObjects: 2 })).rejects.toThrowError(
        /object count exceeds the safety limit/,
      );
    });

    it('should reject a single object larger than the per-object limit', async () => {
      const packBuffer = createSamplePackBuffer();
      const [, contentBuffer] = getPackMeta(packBuffer);

      await expect(
        getContents(contentBuffer, 1, { maxDecompressedObjectSizeBytes: 16 }),
      ).rejects.toThrowError(/object decompressed size exceeds the safety limit/);
    });

    it('should reject multiple objects that together exceed the cumulative budget', async () => {
      const packBuffer = createMultiObjectSamplePackBuffer();
      const [, contentBuffer] = getPackMeta(packBuffer);
      const firstSize = Buffer.byteLength(TEST_MULTI_OBJ_COMMIT_CONTENT[0].content);
      const secondSize = Buffer.byteLength(TEST_MULTI_OBJ_COMMIT_CONTENT[1].content);
      // Room for the first object but not for both.
      const maxDecompressedPackSizeBytes = firstSize + secondSize - 1;

      await expect(
        getContents(contentBuffer, TEST_MULTI_OBJ_COMMIT_CONTENT.length, {
          maxDecompressedPackSizeBytes,
        }),
      ).rejects.toThrowError(/PACK decompressed size exceeds the safety limit/);
    });

    it('should reject a compressible PACK when the configured expansion ratio is too low', async () => {
      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        'author Test <test@example.com> 1234567890 +0000\n' +
        'committer Test <test@example.com> 1234567890 +0000\n\n' +
        'A'.repeat(2 * 1024);
      const packBuffer = createSamplePackBuffer(1, commitContent);
      const [, contentBuffer] = getPackMeta(packBuffer);

      await expect(
        getContents(contentBuffer, 1, { maxPackExpansionRatio: 2 }),
      ).rejects.toThrowError(/decompressed size exceeds the safety limit/);
    });

    it('should accept a compressible PACK when the configured expansion ratio allows it', async () => {
      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        'author Test <test@example.com> 1234567890 +0000\n' +
        'committer Test <test@example.com> 1234567890 +0000\n\n' +
        'A'.repeat(128 * 1024);
      const packBuffer = createSamplePackBuffer(1, commitContent);
      const [, contentBuffer] = getPackMeta(packBuffer);

      const entries = await getContents(contentBuffer, 1, { maxPackExpansionRatio: 10_000 });
      expect(entries).toHaveLength(1);
      expect(entries[0].content).toBe(commitContent);
    });

    it('should not let trailing padding raise the decompression allowance', async () => {
      // A tiny payload behind a header declaring 256 MiB, followed by padding that would
      // otherwise buy a 100x expansion allowance against the size of the request body.
      const compressed = deflateSync(Buffer.from('A'.repeat(64), 'utf8'));
      const lyingHeader = encodeGitObjectHeader(1, 256 * 1024 * 1024);
      const packHeader = Buffer.alloc(12);
      packHeader.write(PACK_SIGNATURE, 0, 4, 'utf-8');
      packHeader.writeUInt32BE(2, 4);
      packHeader.writeUInt32BE(1, 8);
      const padding = Buffer.alloc(8 * 1024 * 1024, 0x41);
      const [, contentBuffer] = getPackMeta(
        Buffer.concat([packHeader, lyingHeader, compressed, padding]),
      );

      await expect(getContents(contentBuffer, 1)).rejects.toThrowError(
        /object decompressed size exceeds the safety limit/,
      );
    });

    it('should log object metadata without logging decompressed contents', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const commitContent =
          'tree 1234567890abcdef1234567890abcdef12345678\n' +
          'author Test <test@example.com> 1234567890 +0000\n' +
          'committer Test <test@example.com> 1234567890 +0000\n\n' +
          'SENSITIVE-PAYLOAD';
        const packBuffer = createSamplePackBuffer(1, commitContent);
        const [, contentBuffer] = getPackMeta(packBuffer);

        await getContents(contentBuffer, 1);

        const logged = logSpy.mock.calls.flat().join('\n');
        expect(logged).not.toContain('SENSITIVE-PAYLOAD');
        expect(logged).toContain('commit=1');
      } finally {
        logSpy.mockRestore();
      }
    });
  });

  describe('exec', () => {
    it('should add error step if req.body is missing', async () => {
      req.body = undefined;
      const result = await exec(req, action);

      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.stepName).toBe('parsePackFile');
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('No body found in request');
    });

    it('should add error step if req.body is empty', async () => {
      req.body = Buffer.alloc(0);
      const result = await exec(req, action);

      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.stepName).toBe('parsePackFile');
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('No body found in request');
    });

    it('should add error step if no ref updates found', async () => {
      const packetLines = ['some other line\n', 'another line\n'];
      req.body = createPacketLineBuffer(packetLines);
      const result = await exec(req, action);

      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.stepName).toBe('parsePackFile');
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('No ref updates found');
    });

    it('should add error step if multiple branch ref updates found', async () => {
      const mainOldCommit = 'a'.repeat(40);
      const mainNewCommit = 'b'.repeat(40);
      const developOldCommit = 'c'.repeat(40);
      const developNewCommit = 'd'.repeat(40);
      const packetLines = [
        `${mainOldCommit} ${mainNewCommit} refs/heads/main\0caps\n`,
        `${developOldCommit} ${developNewCommit} refs/heads/develop\0caps\n`,
      ];
      req.body = createPacketLineBuffer(packetLines);
      const result = await exec(req, action);

      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.stepName).toBe('parsePackFile');
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('push a single branch or tag at a time');
      expect(step.logs.some((l: string) => l.includes('Received 2 ref updates (branches).'))).toBe(
        true,
      );
    });

    it('should add error step if extra part in ref update', async () => {
      const packetLines = ['oldhash1 newhash1 extra-part refs/heads/main\0caps\n'];
      req.body = createPacketLineBuffer(packetLines);
      const result = await exec(req, action);

      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.stepName).toBe('parsePackFile');
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Invalid ref update format');
    });

    it('should add error step if PACK data is missing', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/feature/test';
      const packetLines = [`${oldCommit} ${newCommit} ${ref}\0capa\n`];
      req.body = createPacketLineBuffer(packetLines);

      const result = await exec(req, action);

      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.stepName).toBe('parsePackFile');
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('PACK data is missing');

      expect(action.branch).toBe(ref);
      expect(action.setCommit).toHaveBeenCalledOnce();
      expect(action.setCommit).toHaveBeenCalledWith(oldCommit, newCommit);
    });

    it('should add error step if PACK decompression exceeds the safety limit', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/main';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;
      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        'parent abcdef1234567890abcdef1234567890abcdef12\n' +
        'author Test Author <author@example.com> 1234567890 +0000\n' +
        'committer Test Committer <committer@example.com> 1234567890 +0000\n\n' +
        'A'.repeat(128 * 1024);
      const packBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      const result = await exec(req, action);
      const step = result.steps[0];

      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('decompressed size exceeds the safety limit');
      expect(result.commitData).toEqual([]);
    });

    it('should successfully parse a valid push request (simulated)', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/main';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;

      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        'parent abcdef1234567890abcdef1234567890abcdef12\n' +
        'author Test Author <author@example.com> 1234567890 +0000\n' +
        'committer Test Committer <committer@example.com> 1234567890 +0000\n\n' +
        'feat: Add new feature\n\n' +
        'This is the commit body.';

      const numEntries = 1;
      const packBuffer = createSamplePackBuffer(numEntries, commitContent, 1);
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      // Check step and action properties
      const step = action.steps.find((s) => s.stepName === 'parsePackFile');
      expect(step).toBeDefined();
      expect(step.error).toBe(false);
      expect(step.errorMessage).toBeNull();

      expect(action.actionType).toBe('branch');
      expect(action.branch).toBe(ref);
      expect(action.setCommit).toHaveBeenCalledWith(oldCommit, newCommit);
      expect(action.commitFrom).toBe(oldCommit);
      expect(action.commitTo).toBe(newCommit);
      expect(action.user).toBeNull();
      expect(action.userEmail).toBeNull();

      // Check parsed commit data
      expect(action.commitData).toHaveLength(1);
      expect(action.commitData[0].message).toBe(
        'feat: Add new feature\n\nThis is the commit body.',
      );

      const parsedCommit = action.commitData[0];
      expect(parsedCommit.tree).toBe('1234567890abcdef1234567890abcdef12345678');
      expect(parsedCommit.parent).toBe('abcdef1234567890abcdef1234567890abcdef12');
      expect(parsedCommit.author).toBe('Test Author');
      expect(parsedCommit.committer).toBe('Test Committer');
      expect(parsedCommit.commitTimestamp).toBe('1234567890');
      expect(parsedCommit.message).toBe('feat: Add new feature\n\nThis is the commit body.');
      expect(parsedCommit.authorEmail).toBe('author@example.com');

      expect(step.content.meta).toEqual({
        sig: PACK_SIGNATURE,
        version: 2,
        entries: numEntries,
      });
    });

    it('should capture the client capability list from the first ref update line', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/main';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0report-status side-band-64k agent=git/2.42.0\n`;

      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        'parent abcdef1234567890abcdef1234567890abcdef12\n' +
        'author Test Author <author@example.com> 1234567890 +0000\n' +
        'committer Test Committer <committer@example.com> 1234567890 +0000\n\n' +
        'feat: Add new feature\n';

      const packBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      const result = await exec(req, action);

      expect(result.capabilities).toEqual(['report-status', 'side-band-64k', 'agent=git/2.42.0']);
    });

    it('should set an empty capability list when the ref update line has no capabilities', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/main';
      // no NUL byte, so no capability list
      const packetLines = [`${oldCommit} ${newCommit} ${ref}\n`];
      req.body = createPacketLineBuffer(packetLines);

      const result = await exec(req, action);

      expect(result.capabilities).toEqual([]);
    });

    it('should successfully parse a valid push request (captured)', async () => {
      const oldCommit = '640bd00d63208466021143366adbc926824ba66f';
      const newCommit = '93ca160407a9660c5ef81b951892b7a9ab1c41ca';
      const ref = 'refs/heads/main';
      const numEntries = 4;
      const tree = 'e4dbd7b12566edee6840bf053b70a81897bcf9cd';
      const parent = '640bd00d63208466021143366adbc926824ba66f';
      const author = 'Kris West';
      const timestamp = '1758647093';
      const message = 'test: test commit for pack capture Tue Sep 23 18:04:53 BST 2025';

      // see ../fixtures/captured-push.bin for details of how the content of this file were captured
      const capturedPushPath = path.join(__dirname, 'fixtures', 'captured-push.bin');
      const pushBuffer = fs.readFileSync(capturedPushPath);
      req.body = pushBuffer;

      const result = await exec(req, action);
      expect(result).toBe(action);

      // Check step and action properties
      const step = action.steps.find((s) => s.stepName === 'parsePackFile');
      expect(step).toBeDefined();
      expect(step.error).toBe(false);
      expect(step.errorMessage).toBeNull();

      expect(action.actionType).toBe('branch');
      expect(action.branch).toBe(ref);
      expect(action.setCommit).toHaveBeenCalledWith(oldCommit, newCommit);
      expect(action.commitFrom).toBe(oldCommit);
      expect(action.commitTo).toBe(newCommit);
      expect(action.user).toBeNull();

      // Check parsed commit data
      expect(action.commitData).toHaveLength(1);
      expect(action.commitData[0].message).toBe(message);

      const parsedCommit = action.commitData[0];
      expect(parsedCommit.tree).toBe(tree);
      expect(parsedCommit.parent).toBe(parent);
      expect(parsedCommit.author).toBe(author);
      expect(parsedCommit.committer).toBe(author);
      expect(parsedCommit.commitTimestamp).toBe(timestamp);
      expect(parsedCommit.message).toBe(message);

      expect(step.content.meta).toEqual({
        sig: PACK_SIGNATURE,
        version: 2,
        entries: numEntries,
      });
    });

    it('should successfully parse a valid multi-object push request (simulated)', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/main';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;

      const packBuffer = createMultiObjectSamplePackBuffer();
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      // Check step and action properties
      const step = action.steps.find((s) => s.stepName === 'parsePackFile');
      expect(step).toBeDefined();
      expect(step.error).toBe(false);
      expect(step.errorMessage).toBeNull();

      expect(action.actionType).toBe('branch');
      expect(action.branch).toBe(ref);
      expect(action.setCommit).toHaveBeenCalledWith(oldCommit, newCommit);
      expect(action.commitFrom).toBe(oldCommit);
      expect(action.commitTo).toBe(newCommit);
      expect(action.user).toBeNull();
      expect(action.userEmail).toBeNull();

      // Check parsed commit messages only
      const expectedCommits = TEST_MULTI_OBJ_COMMIT_CONTENT.filter((v) => v.type === 1);

      expect(action.commitData).toHaveLength(expectedCommits.length);

      for (let i = 0; i < expectedCommits.length; i++) {
        expect(action.commitData[i].message).toBe(
          expectedCommits[i].message.trim(), // trailing new lines will be removed from messages
        );
        expect(action.commitData[i].tree).toBe(expectedCommits[i].tree);
        expect(action.commitData[i].parent).toBe(expectedCommits[i].parent);
        expect(action.commitData[i].author).toBe(expectedCommits[i].author);
        expect(action.commitData[i].authorEmail).toBe(expectedCommits[i].authorEmail);
        expect(action.commitData[i].committer).toBe(expectedCommits[i].committer);
        expect(action.commitData[i].committerEmail).toBe(expectedCommits[i].committerEmail);
        expect(action.commitData[i].commitTimestamp).toBe(expectedCommits[i].commitTimestamp);
      }

      expect(step.content.meta).toEqual({
        sig: PACK_SIGNATURE,
        version: 2,
        entries: TEST_MULTI_OBJ_COMMIT_CONTENT.length,
      });
    });

    it('should handle initial commit (zero hash oldCommit)', async () => {
      const oldCommit = '0'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/main';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;

      // Commit content without a parent line
      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        'author Test Author <test@example.com> 1234567890 +0000\n' +
        'committer Test Committer <committer@example.com> 1234567890 +0100\n\n' +
        'feat: Initial commit';

      const packBuffer = createSamplePackBuffer(1, commitContent, 1); // Use real zlib
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps.find((s) => s.stepName === 'parsePackFile');
      expect(step).toBeDefined();
      expect(step.error).toBe(false);

      expect(action.branch).toBe(ref);
      expect(action.setCommit).toHaveBeenCalledWith(oldCommit, newCommit);

      // commitFrom should still be the zero hash
      expect(action.commitFrom).toBe(oldCommit);
      expect(action.commitTo).toBe(newCommit);
      expect(action.user).toBeNull();

      // Check parsed commit data reflects no parent (zero hash)
      expect(action.commitData[0].parent).toBe(oldCommit);
    });

    it.each([
      ['an existing commit', 'c'.repeat(40)],
      ['a new history', EMPTY_COMMIT_HASH],
    ])(
      'should set commitFrom to the parent of the last commit for a new branch from %s',
      async (_from, base) => {
        const commitContent = (parent: string) =>
          `tree ${'1'.repeat(40)}\n` +
          (parent === EMPTY_COMMIT_HASH ? '' : `parent ${parent}\n`) +
          'author A <a@a> 123 +0000\n' +
          'committer C <c@c> 456 +0000\n\n' +
          'message';
        const packetLine = `${EMPTY_COMMIT_HASH} ${'b'.repeat(40)} refs/heads/new\0capabilities\n`;
        // Pack order: newest commit first
        const packBuffer = createMultiTagPackBuffer(
          [commitContent('d'.repeat(40)), commitContent(base)],
          1,
        );
        req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

        await exec(req, action);

        expect(action.commitData).toHaveLength(2);
        expect(action.commitFrom).toBe(base);
      },
    );

    it('should handle commit with multiple parents (merge commit)', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'c'.repeat(40);
      const ref = 'refs/heads/main';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;

      const parent1 = 'b1'.repeat(20);
      const parent2 = 'b2'.repeat(20);
      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        `parent ${parent1}\n` +
        `parent ${parent2}\n` +
        'author Test Author <test@example.com> 1234567890 +0000\n' +
        'committer Test Committer <committer@example.com> 1234567890 +0100\n\n' +
        "Merge branch 'feature'";

      const packBuffer = createSamplePackBuffer(1, commitContent, 1); // Use real zlib
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      // Check step and action properties
      const step = action.steps.find((s) => s.stepName === 'parsePackFile');
      expect(step).toBeDefined();
      expect(step.error).toBe(false);

      expect(action.branch).toBe(ref);
      expect(action.setCommit).toHaveBeenCalledWith(oldCommit, newCommit);

      // Parent should be the FIRST parent in the commit content
      expect(action.commitData[0].parent).toBe(parent1);
    });

    it('should add error step if getCommitData throws error', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/main';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;

      // Malformed commit content - missing tree line
      const commitContent =
        'parent abcdef1234567890abcdef1234567890abcdef12\n' +
        'author Test Author <author@example.com> 1678886400 +0000\n' +
        'committer Test Committer <committer@example.com> 1678886460 +0100\n\n' +
        'feat: Missing tree';

      const packBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps.find((s) => s.stepName === 'parsePackFile');
      expect(step).toBeDefined();
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Invalid commit data: Missing tree');
    });

    it('should add error step if data after flush packet does not start with "PACK"', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/main';
      const packetLines = [`${oldCommit} ${newCommit} ${ref}\0capa\n`];

      const packetLineBuffer = createPacketLineBuffer(packetLines);
      const garbageData = Buffer.from('NOT PACK DATA');
      req.body = Buffer.concat([packetLineBuffer, garbageData]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps[0];
      expect(step.stepName).toBe('parsePackFile');
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Invalid PACK data structure');
      expect(step.errorMessage).not.toContain('PACK data is missing');

      expect(action.branch).toBe(ref);
      expect(action.setCommit).toHaveBeenCalledWith(oldCommit, newCommit);
    });

    it('should add error step if multiple tree lines are found in a commit', async () => {
      const commitContent =
        'tree 123\ntree 456\nparent 789\nauthor Test Author <test@example.com> 1234567890 +0000\ncommitter Test Committer <committer@example.com> 1234567890 +0000\n\nCommit message';
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const samplePackBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([
        createPacketLineBuffer([`${oldCommit} ${newCommit} refs/heads/main\0caps\n`]),
        samplePackBuffer,
      ]);
      const result = await exec(req, action);
      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Multiple tree lines found in commit.');
    });

    it('should add error step if multiple author lines are found in a commit', async () => {
      const commitContent =
        'tree 123\nauthor Test Author <test@example.com> 1234567890 +0000\nauthor Test Author <test@example.com> 1234567890 +0000\nparent 789\ncommitter Test Committer <committer@example.com> 1234567890 +0000\n\nCommit message';
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const samplePackBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([
        createPacketLineBuffer([`${oldCommit} ${newCommit} refs/heads/main\0caps\n`]),
        samplePackBuffer,
      ]);
      const result = await exec(req, action);
      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Multiple author lines found in commit.');
    });

    it('should add error step if multiple committer lines are found in a commit', async () => {
      const commitContent =
        'tree 123\nauthor Test Author <test@example.com> 1234567890 +0000\ncommitter Test Committer <committer@example.com> 1234567890 +0000\ncommitter Test Committer <committer@example.com> 1234567890 +0000\nparent 789\n\nCommit message';
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const samplePackBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([
        createPacketLineBuffer([`${oldCommit} ${newCommit} refs/heads/main\0caps\n`]),
        samplePackBuffer,
      ]);
      const result = await exec(req, action);
      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Multiple committer lines found in commit.');
    });

    it('should correctly handle trailing new lines in the commit content', async () => {
      const commitContent =
        'tree 123\nparent 789\nauthor Test Author <test@example.com> 1234567890 +0000\ncommitter Test Committer <committer@example.com> 1234567890 +0000\n\nCommit message\n\n\n';
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const samplePackBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([
        createPacketLineBuffer([`${oldCommit} ${newCommit} refs/heads/main\0caps\n`]),
        samplePackBuffer,
      ]);
      const result = await exec(req, action);
      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.error).toBe(false);
      expect(step.errorMessage).toBeNull();
      expect(action.commitData[0].message).toBe('Commit message');
    });

    it('should correctly handle trailing spaces in the commit content', async () => {
      const commitContent =
        'tree 123\nparent 789\nauthor Test Author <test@example.com> 1234567890 +0000\ncommitter Test Committer <committer@example.com> 1234567890 +0000\n\nCommit message   ';
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const samplePackBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([
        createPacketLineBuffer([`${oldCommit} ${newCommit} refs/heads/main\0caps\n`]),
        samplePackBuffer,
      ]);
      const result = await exec(req, action);
      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.error).toBe(false);
      expect(step.errorMessage).toBeNull();
      expect(action.commitData[0].message).toBe('Commit message');
    });

    it('should error if commit data is empty (headerEndIndex is -1)', async () => {
      const commitContent = 'tree 123';
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const samplePackBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([
        createPacketLineBuffer([`${oldCommit} ${newCommit} refs/heads/main\0caps\n`]),
        samplePackBuffer,
      ]);
      const result = await exec(req, action);
      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Invalid commit data');
      expect(action.commitData).toHaveLength(0);
    });

    it('should correctly identify PACK data even if "PACK" appears in packet lines', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/develop';
      const packetLines = [
        `${oldCommit} ${newCommit} ${ref}\0capa\n`,
        'some other data containing PACK keyword', // Include "PACK" within a packet line's content
      ];

      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        `parent ${oldCommit}\n` +
        'author Test Author <author@example.com> 1234567890 +0000\n' +
        'committer Test Committer <committer@example.com> 1234567890 +0000\n\n' +
        'Test commit message with PACK inside';
      const samplePackBuffer = createSamplePackBuffer(1, commitContent, 1);
      const packetLineBuffer = createPacketLineBuffer(packetLines);
      req.body = Buffer.concat([packetLineBuffer, samplePackBuffer]);

      const result = await exec(req, action);

      expect(result).toBe(action);
      expect(action.steps).toHaveLength(1);

      // Check that the step was added correctly, and no error present
      const step = action.steps[0];
      expect(step.stepName).toBe('parsePackFile');
      expect(step.error).toBe(false);
      expect(step.errorMessage).toBeNull();

      // Verify action properties were parsed correctly
      expect(action.branch).toBe(ref);
      expect(action.setCommit).toHaveBeenCalledWith(oldCommit, newCommit);
      expect(action.commitFrom).toBe(oldCommit);
      expect(action.commitTo).toBe(newCommit);
      expect(Array.isArray(action.commitData)).toBe(true);
      expect(action.commitData).toHaveLength(1);
      expect(action.commitData[0].message).toBe('Test commit message with PACK inside');
      expect(action.commitData[0].committer).toBe('Test Committer');
      expect(action.user).toBeNull();
    });

    it('should handle PACK data starting immediately after flush packet', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/master';
      const packetLines = [`${oldCommit} ${newCommit} ${ref}\0`];

      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        `parent ${oldCommit}\n` +
        'author Test Author <author@example.com> 1234567890 +0000\n' +
        'committer Test Committer <committer@example.com> 1234567890 +0000\n\n' +
        'Commit A';

      const samplePackBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([createPacketLineBuffer(packetLines), samplePackBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps[0];
      expect(step.error).toBe(false);
      expect(action.commitData[0].message).toBe('Commit A');
    });

    it('should add error step if PACK header parsing fails (getPackMeta with wrong signature)', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/fix';
      const packetLines = [`${oldCommit} ${newCommit} ${ref}\0capa\n`];

      const packetLineBuffer = createPacketLineBuffer(packetLines);
      const badPackBuffer = createSamplePackBuffer();
      badPackBuffer.write('AAAA', 0, 4, 'utf-8'); // Invalid signature, should be 'PACK'

      req.body = Buffer.concat([packetLineBuffer, badPackBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps[0];
      expect(step.stepName).toBe('parsePackFile');
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Invalid PACK data structure');
    });

    it('should return empty commitData on empty branch push', async () => {
      const emptyPackBuffer = createEmptyPackBuffer();
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/feature/emptybranch';
      const packetLine = `${EMPTY_COMMIT_HASH} ${newCommit} ${ref}\0capabilities\n`;

      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), emptyPackBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps.find((s) => s.stepName === 'parsePackFile');
      expect(step).toBeTruthy();
      expect(step.error).toBe(false);

      expect(action.actionType).toBe('branch');
      expect(action.branch).toBe(ref);
      expect(action.setCommit).toHaveBeenCalledWith(EMPTY_COMMIT_HASH, newCommit);
      expect(action.commitData).toHaveLength(0);
      expect(action.user).toBeNull();
      expect(action.userEmail).toBeNull();
    });

    it('rejects a push whose old commit ID is not a valid object ID', async () => {
      const emptyPackBuffer = createEmptyPackBuffer();
      const maliciousOldCommit = '../../mnt/evidence/x';
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/feature/attack';
      const packetLine = `${maliciousOldCommit} ${newCommit} ${ref}\0capabilities\n`;

      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), emptyPackBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps.find((s: any) => s.stepName === 'parsePackFile');
      expect(step).toBeTruthy();
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Invalid commit ID format');
    });

    it('rejects a push whose new commit ID is not a valid object ID', async () => {
      const emptyPackBuffer = createEmptyPackBuffer();
      const oldCommit = 'a'.repeat(40);
      const maliciousNewCommit = '../../etc/passwd';
      const ref = 'refs/heads/feature/attack';
      const packetLine = `${oldCommit} ${maliciousNewCommit} ${ref}\0capabilities\n`;

      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), emptyPackBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps.find((s: any) => s.stepName === 'parsePackFile');
      expect(step).toBeTruthy();
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Invalid commit ID format');
    });

    it('should successfully parse a valid tag push request', async () => {
      const oldCommit = '0'.repeat(40);
      const newCommit = 'c'.repeat(40);
      const ref = 'refs/tags/v1.0.0';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;

      const tagContent =
        'object 1234567890abcdef1234567890abcdef12345678\n' +
        'type commit\n' +
        'tag v1.0.0\n' +
        'tagger Test Tagger <tagger@example.com> 1234567890 +0000\n\n' +
        'Release v1.0.0';

      const packBuffer = createSampleTagPackBuffer(tagContent);
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps.find((s: any) => s.stepName === 'parsePackFile');
      expect(step).toBeDefined();
      expect(step.error).toBe(false);
      expect(step.errorMessage).toBeNull();

      expect(action.tags).toEqual([ref]);
      expect(action.branch).toBeNull();
      expect(action.setCommit).toHaveBeenCalledWith(oldCommit, newCommit);
      expect(action.commitFrom).toBe(oldCommit);
      expect(action.commitTo).toBe(newCommit);
      expect(action.user).toBeNull();
      expect(action.userEmail).toBeNull();

      expect(action.tagData).toHaveLength(1);
      expect(action.tagData[0].tagName).toBe('v1.0.0');
      expect(action.tagData[0].tagger).toBe('Test Tagger');
      expect(action.tagData[0].taggerEmail).toBe('tagger@example.com');
      expect(action.tagData[0].message).toBe('Release v1.0.0');
      expect(action.tagData[0].object).toBe('1234567890abcdef1234567890abcdef12345678');
      expect(action.tagData[0].type).toBe('commit');
      expect(action.commitData).toHaveLength(0);
    });

    it('should use req.user identity, not commit committer identity', async () => {
      const oldCommit = 'a'.repeat(40);
      const newCommit = 'b'.repeat(40);
      const ref = 'refs/heads/main';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;

      // Commit with committer alice
      const commitContent =
        'tree 1234567890abcdef1234567890abcdef12345678\n' +
        'parent abcdef1234567890abcdef1234567890abcdef12\n' +
        'author Alice Author <alice@example.com> 1234567890 +0000\n' +
        'committer Alice Committer <alice@example.com> 1234567890 +0000\n\n' +
        'feat: A commit by alice\n';

      const packBuffer = createSamplePackBuffer(1, commitContent, 1);
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      // Authenticated as mallory
      req.user = { username: 'mallory', email: 'mallory@example.com' };

      const result = await exec(req, action);
      expect(result).toBe(action);

      // action.user should be mallory (from req.user), not alice (from commit)
      expect(action.user).toBe('mallory');
      expect(action.userEmail).toBe('mallory@example.com');
      expect(action.pusherVerified).toBe(true);

      // But commit data should still show alice as committer
      expect(action.commitData[0].committer).toBe('Alice Committer');
    });

    it('should set actionType to TAG for tag refs', async () => {
      const oldCommit = '0'.repeat(40);
      const newCommit = 'd'.repeat(40);
      const ref = 'refs/tags/v2.0.0';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;

      const tagContent =
        'object abcdef1234567890abcdef1234567890abcdef12\n' +
        'type commit\n' +
        'tag v2.0.0\n' +
        'tagger Another Tagger <another@example.com> 9876543210 +0000\n\n' +
        'Release v2.0.0';

      const packBuffer = createSampleTagPackBuffer(tagContent);
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), packBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      expect(action.actionType).toBe('tag');
      expect(action.tags).toEqual([ref]);
    });

    it('should block a multi-tag push request (e.g. git push --tags)', async () => {
      const old1 = '0'.repeat(40);
      const new1 = 'a'.repeat(40);
      const old2 = '0'.repeat(40);
      const new2 = 'b'.repeat(40);
      const ref1 = 'refs/tags/v1.0.0';
      const ref2 = 'refs/tags/v2.0.0';
      const packetLines = [`${old1} ${new1} ${ref1}\0capabilities\n`, `${old2} ${new2} ${ref2}\n`];

      const tag1Content =
        'object 1234567890abcdef1234567890abcdef12345678\n' +
        'type commit\n' +
        'tag v1.0.0\n' +
        'tagger Tagger One <one@example.com> 1234567890 +0000\n\n' +
        'Release v1.0.0';
      const tag2Content =
        'object abcdef1234567890abcdef1234567890abcdef12\n' +
        'type commit\n' +
        'tag v2.0.0\n' +
        'tagger Tagger Two <two@example.com> 1234567891 +0000\n\n' +
        'Release v2.0.0';

      const packBuffer = createMultiTagPackBuffer([tag1Content, tag2Content]);
      req.body = Buffer.concat([createPacketLineBuffer(packetLines), packBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps.find((s: any) => s.stepName === 'parsePackFile');
      expect(step).toBeDefined();
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Multi-ref pushes are not supported');
      expect(step.errorMessage).toContain('push a single branch or tag at a time');
      expect(step.logs.some((l: string) => l.includes('Received 2 ref updates (tags).'))).toBe(
        true,
      );

      expect(action.actionType).toBeNull();
      expect(action.tags).toBeNull();
      expect(action.setCommit).not.toHaveBeenCalled();
      expect(action.tagData).toEqual([]);
    });

    it('should block mixed tag and branch ref updates', async () => {
      const packetLines = [
        `${'a'.repeat(40)} ${'b'.repeat(40)} refs/tags/v1.0.0\0caps\n`,
        `${'c'.repeat(40)} ${'d'.repeat(40)} refs/heads/main\n`,
      ];
      req.body = createPacketLineBuffer(packetLines);
      const result = await exec(req, action);

      expect(result).toBe(action);
      const step = action.steps[0];
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('push a single branch or tag at a time');
      expect(
        step.logs.some((l: string) =>
          l.includes('Received 2 ref updates (mixed branch and tag refs).'),
        ),
      ).toBe(true);
    });

    it('should block lightweight (non-annotated) tag push', async () => {
      const oldCommit = '0'.repeat(40);
      const newCommit = 'e'.repeat(40);
      const ref = 'refs/tags/v-lightweight';
      const packetLine = `${oldCommit} ${newCommit} ${ref}\0capabilities\n`;

      const emptyPackBuffer = createEmptyPackBuffer();
      req.body = Buffer.concat([createPacketLineBuffer([packetLine]), emptyPackBuffer]);

      const result = await exec(req, action);
      expect(result).toBe(action);

      const step = action.steps.find((s: any) => s.stepName === 'parsePackFile');
      expect(step).toBeDefined();
      expect(step.error).toBe(true);
      expect(step.errorMessage).toContain('Lightweight (non-annotated) tags are not supported');
    });
  });

  describe('push id scoping', () => {
    const REPO_1_URL = 'https://example.com/repo1.git';
    const REPO_2_URL = 'https://example.com/repo2.git';
    const newCommit = 'b'.repeat(40);

    const buildBranchPushBody = (ref: string, oldCommit: string): Buffer =>
      Buffer.concat([
        createPacketLineBuffer([`${oldCommit} ${newCommit} ${ref}\0capabilities\n`]),
        createSamplePackBuffer(),
      ]);

    const parseWithRealAction = async (url: string, body: Buffer): Promise<Action> => {
      const realAction = new Action('initial-id', RequestType.PUSH, 'POST', 1234567890, url);
      const result = await exec({ body } as Request, realAction);
      const step = result.steps.find((s) => s.stepName === 'parsePackFile');
      expect(step?.error).toBe(false);
      return result;
    };

    it('should derive different ids for the same push body sent to different repositories', async () => {
      const ref = 'refs/heads/feature/scoped';
      const oldCommit = 'a'.repeat(40);
      const body = buildBranchPushBody(ref, oldCommit);

      const repo1 = await parseWithRealAction(REPO_1_URL, body);
      const repo2 = await parseWithRealAction(REPO_2_URL, body);

      expect(repo1.branch).toBe(ref);
      expect(repo2.branch).toBe(ref);
      expect(repo1.tags).toBeUndefined();
      expect(repo2.tags).toBeUndefined();

      expect(repo1.id).not.toBe(repo2.id);
      expect(repo1.id).toBe(
        buildPushId({
          url: REPO_1_URL,
          branch: ref,
          tags: repo1.tags,
          commitFrom: oldCommit,
          commitTo: newCommit,
        }),
      );
      expect(repo2.id).toBe(
        buildPushId({
          url: REPO_2_URL,
          branch: ref,
          tags: repo2.tags,
          commitFrom: oldCommit,
          commitTo: newCommit,
        }),
      );
    });

    it('should derive different ids for the same push body sent to different refs', async () => {
      const oldCommit = 'a'.repeat(40);

      const spike = await parseWithRealAction(
        REPO_1_URL,
        buildBranchPushBody('refs/heads/spike', oldCommit),
      );
      const release = await parseWithRealAction(
        REPO_1_URL,
        buildBranchPushBody('refs/heads/release-x', oldCommit),
      );

      expect(spike.id).not.toBe(release.id);
      expect(spike.id).toBe(
        buildPushId({
          url: REPO_1_URL,
          branch: 'refs/heads/spike',
          tags: spike.tags,
          commitFrom: oldCommit,
          commitTo: newCommit,
        }),
      );
      expect(release.id).toBe(
        buildPushId({
          url: REPO_1_URL,
          branch: 'refs/heads/release-x',
          tags: release.tags,
          commitFrom: oldCommit,
          commitTo: newCommit,
        }),
      );
    });

    it('should compute the id from the raw ref-line oids even when commitFrom is rewritten for a new branch', async () => {
      const ref = 'refs/heads/feature/new-branch';
      const parent = 'c'.repeat(40);
      const commitContent =
        `tree ${'d'.repeat(40)}\n` +
        `parent ${parent}\n` +
        'author A <a@a> 123 +0000\n' +
        'committer C <c@c> 456 +0000\n\n' +
        'message';
      const body = Buffer.concat([
        createPacketLineBuffer([`${EMPTY_COMMIT_HASH} ${newCommit} ${ref}\0capabilities\n`]),
        createSamplePackBuffer(1, commitContent, 1),
      ]);

      const parsed = await parseWithRealAction(REPO_1_URL, body);

      // parsePush rewrites commitFrom to the parent of the last commit in the pack
      expect(parsed.commitFrom).toBe(parent);
      expect(parsed.commitFrom).not.toBe(EMPTY_COMMIT_HASH);
      // id still derived from the raw values on the ref line
      expect(parsed.id).toBe(
        buildPushId({
          url: REPO_1_URL,
          branch: ref,
          tags: parsed.tags,
          commitFrom: EMPTY_COMMIT_HASH,
          commitTo: newCommit,
        }),
      );
    });

    describe('tag pushes', () => {
      const TAG_1 = 'refs/tags/v1.0.0';
      const TAG_2 = 'refs/tags/v2.0.0';
      const TAG_OBJ_1 = 'a'.repeat(40);
      const TAG_OBJ_2 = 'b'.repeat(40);
      // a commit that already exists upstream, e.g. an old vulnerable release
      const OLD_RELEASE_COMMIT = 'e'.repeat(40);
      const tag1Content =
        'object 1234567890abcdef1234567890abcdef12345678\n' +
        'type commit\n' +
        'tag v1.0.0\n' +
        'tagger Tagger One <one@example.com> 1234567890 +0000\n\n' +
        'Release v1.0.0';
      const tag2Content =
        'object abcdef1234567890abcdef1234567890abcdef12\n' +
        'type commit\n' +
        'tag v2.0.0\n' +
        'tagger Tagger Two <two@example.com> 1234567891 +0000\n\n' +
        'Release v2.0.0';

      const buildTagPushBody = (refLines: string[], tagContents: string[]): Buffer =>
        Buffer.concat([createPacketLineBuffer(refLines), createMultiTagPackBuffer(tagContents)]);

      const parseExpectingRejection = async (body: Buffer): Promise<Action> => {
        const realAction = new Action(
          'initial-id',
          RequestType.PUSH,
          'POST',
          1234567890,
          REPO_1_URL,
        );
        const result = await exec({ body } as Request, realAction);
        const step = result.steps.find((s) => s.stepName === 'parsePackFile');
        expect(step?.error).toBe(true);
        expect(step?.errorMessage).toContain('Multi-ref pushes are not supported');
        return result;
      };

      it('should bind the id of a single-tag push to the object the tag points to', async () => {
        const genuine = await parseWithRealAction(
          REPO_1_URL,
          buildTagPushBody(
            [`${EMPTY_COMMIT_HASH} ${TAG_OBJ_1} ${TAG_1}\0capabilities\n`],
            [tag1Content],
          ),
        );
        const retargeted = await parseWithRealAction(
          REPO_1_URL,
          buildTagPushBody(
            [`${EMPTY_COMMIT_HASH} ${OLD_RELEASE_COMMIT} ${TAG_1}\0capabilities\n`],
            [tag1Content],
          ),
        );

        expect(genuine.tags).toEqual(retargeted.tags);
        expect(genuine.id).toBe(
          buildPushId({
            url: REPO_1_URL,
            tags: [TAG_1],
            commitFrom: EMPTY_COMMIT_HASH,
            commitTo: TAG_OBJ_1,
          }),
        );
        expect(retargeted.id).not.toBe(genuine.id);

        genuine.authorised = true;
        expect(pushWasApproved(genuine, retargeted)).toBe(false);
      });

      it('should reject a multi-tag push so that no ref can escape the commit range that is reviewed', async () => {
        const genuine = await parseExpectingRejection(
          buildTagPushBody(
            [
              `${EMPTY_COMMIT_HASH} ${TAG_OBJ_1} ${TAG_1}\0capabilities\n`,
              `${EMPTY_COMMIT_HASH} ${TAG_OBJ_2} ${TAG_2}\n`,
            ],
            [tag1Content, tag2Content],
          ),
        );
        // it never becomes a reviewable push
        expect(genuine.id).toBe('initial-id');
        expect(genuine.tags).toBeUndefined();

        const replay = await parseExpectingRejection(
          buildTagPushBody(
            [
              `${EMPTY_COMMIT_HASH} ${TAG_OBJ_1} ${TAG_1}\0capabilities\n`,
              `${EMPTY_COMMIT_HASH} ${OLD_RELEASE_COMMIT} ${TAG_2}\n`,
            ],
            [tag1Content],
          ),
        );
        expect(replay.id).toBe('initial-id');
        expect(replay.tagData).toBeUndefined();
      });
    });
  });

  describe('getPackMeta', () => {
    it('should correctly parse PACK header', () => {
      const buffer = createSamplePackBuffer(5); // 5 entries
      const [meta, contentBuff] = getPackMeta(buffer);

      expect(meta).toEqual({
        sig: PACK_SIGNATURE,
        version: 2,
        entries: 5,
      });
      expect(contentBuff).toBeInstanceOf(Buffer);
      expect(contentBuff.length).toBe(buffer.length - 12); // Remaining buffer after header
    });

    it('should handle buffer exactly 12 bytes long', () => {
      const buffer = createSamplePackBuffer(1).slice(0, 12); // Only header
      const [meta, contentBuff] = getPackMeta(buffer);

      expect(meta).toEqual({
        sig: PACK_SIGNATURE,
        version: 2,
        entries: 1,
      });
      expect(contentBuff.length).toBe(0); // No content left
    });
  });
  describe('getCommitData', () => {
    it('should return empty array if no type 1 contents', () => {
      const contents: CommitContent[] = [
        { ...BASE_COMMIT_CONTENT, type: 2, content: 'blob' },
        { ...BASE_COMMIT_CONTENT, type: 3, content: 'tree' },
      ];
      expect(getCommitData(contents)).toEqual([]);
    });

    it('should parse a single valid commit object', () => {
      const commitContent = `tree 123\nparent 456\nauthor Au Thor <a@e.com> 111 +0000\ncommitter Com Itter <c@e.com> 222 +0100\n\nCommit message here`;
      const contents: CommitContent[] = [{ ...BASE_COMMIT_CONTENT, content: commitContent }];
      const result = getCommitData(contents);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        tree: '123',
        parent: '456',
        author: 'Au Thor',
        committer: 'Com Itter',
        committerEmail: 'c@e.com',
        commitTimestamp: '222',
        message: 'Commit message here',
        authorEmail: 'a@e.com',
      });
    });

    it('should parse multiple valid commit objects', () => {
      const commit1 = `tree 111\nparent 000\nauthor A1 <a1@e.com> 1678880001 +0000\ncommitter C1 <c1@e.com> 1678880002 +0000\n\nMsg1`;
      const commit2 = `tree 222\nparent 111\nauthor A2 <a2@e.com> 1678880003 +0100\ncommitter C2 <c2@e.com> 1678880004 +0100\n\nMsg2`;
      const contents: CommitContent[] = [
        { ...BASE_COMMIT_CONTENT, content: commit1 },
        { ...BASE_COMMIT_CONTENT, type: 3, content: 'tree data' }, // non-commit types must be ignored
        { ...BASE_COMMIT_CONTENT, content: commit2 },
      ];

      const result = getCommitData(contents);
      expect(result).toHaveLength(2);

      // Check first commit data
      expect(result[0].message).toBe('Msg1');
      expect(result[0].parent).toBe('000');
      expect(result[0].author).toBe('A1');
      expect(result[0].committer).toBe('C1');
      expect(result[0].authorEmail).toBe('a1@e.com');
      expect(result[0].commitTimestamp).toBe('1678880002');

      // Check second commit data
      expect(result[1].message).toBe('Msg2');
      expect(result[1].parent).toBe('111');
      expect(result[1].author).toBe('A2');
      expect(result[1].committer).toBe('C2');
      expect(result[1].authorEmail).toBe('a2@e.com');
      expect(result[1].commitTimestamp).toBe('1678880004');
    });

    it('should default parent to zero hash if not present', () => {
      const commitContent = `tree 123\nauthor Au Thor <a@e.com> 111 +0000\ncommitter Com Itter <c@e.com> 222 +0100\n\nCommit message here`;
      const contents: CommitContent[] = [{ ...BASE_COMMIT_CONTENT, content: commitContent }];
      const result = getCommitData(contents);
      expect(result[0].parent).toBe('0'.repeat(40));
    });

    it('should handle commit messages with multiple lines', () => {
      const commitContent = `tree 123\nparent 456\nauthor A <a@e.com> 111 +0000\ncommitter C <c@e.com> 222 +0100\n\nLine one\nLine two\n\nLine four`;
      const contents: CommitContent[] = [{ ...BASE_COMMIT_CONTENT, content: commitContent }];
      const result = getCommitData(contents);
      expect(result[0].message).toBe('Line one\nLine two\n\nLine four');
    });

    it('should handle commits without a message body', () => {
      const commitContent = `tree 123\nparent 456\nauthor A <a@e.com> 111 +0000\ncommitter C <c@e.com> 222 +0100\n`;
      const contents: CommitContent[] = [{ ...BASE_COMMIT_CONTENT, content: commitContent }];
      const result = getCommitData(contents);
      expect(result[0].message).toBe('');
    });

    it('should throw error for invalid commit data (missing tree)', () => {
      const commitContent = `parent 456\nauthor A <a@e.com> 1234567890 +0000\ncommitter C <c@e.com> 1234567890 +0000\n\nMsg`;
      const contents: CommitContent[] = [{ ...BASE_COMMIT_CONTENT, content: commitContent }];
      expect(() => getCommitData(contents)).toThrow('Invalid commit data: Missing tree');
    });

    it('should throw error for invalid commit data (missing author)', () => {
      const commitContent = `tree 123\nparent 456\ncommitter C <c@e.com> 1234567890 +0000\n\nMsg`;
      const contents: CommitContent[] = [{ ...BASE_COMMIT_CONTENT, content: commitContent }];
      expect(() => getCommitData(contents)).toThrow('Invalid commit data: Missing author');
    });

    it('should throw error for invalid commit data (missing committer)', () => {
      const commitContent = `tree 123\nparent 456\nauthor A <a@e.com> 1234567890 +0000\n\nMsg`;
      const contents: CommitContent[] = [{ ...BASE_COMMIT_CONTENT, content: commitContent }];
      expect(() => getCommitData(contents)).toThrow('Invalid commit data: Missing committer');
    });

    it('should throw error for invalid author line (missing timezone offset)', () => {
      const commitContent = `tree 123\nparent 456\nauthor A <a@e.com> 1234567890\ncommitter C <c@e.com> 1234567890 +0000\n\nMsg`;
      const contents: CommitContent[] = [{ ...BASE_COMMIT_CONTENT, content: commitContent }];
      expect(() => getCommitData(contents)).toThrow('Failed to parse person line');
    });

    it('should correctly parse a commit with a GPG signature header', () => {
      const gpgSignedCommit =
        'tree b4d3c0ffee1234567890abcdef1234567890aabbcc\n' +
        'parent 01dbeef9876543210fedcba9876543210fedcba\n' +
        'author Test Author <test.author@example.com> 1744814600 +0100\n' +
        'committer Test Committer <test.committer@example.com> 1744814610 +0200\n' +
        'gpgsig -----BEGIN PGP SIGNATURE-----\n \n' +
        ' wsFcBAABCAAQBQJn/8ISCRC1aQ7uu5UhlAAAntAQACeyQd6IykNXiN6m9DfVp8DJ\n' +
        ' UsY64ws+Td0inrEee+cHXVI9uJn15RJYQkICwlM4TZsVGav7nYaVqO+gfAg2ORAH\n' +
        ' ghUnwSFFs7ucN/p0a47ItkJmt04+jQIFlZIC+wy1u2H3aKJwqaF+kGP5SA33ahgV\n' +
        ' ZWviKodXFki8/G+sKB63q1qrDw6aELtftEgeAPQUcuLzj+vu/m3dWrDbatfUXMkC\n' +
        ' JC6PbFajqrJ5pEtFwBqqRE+oIsOM9gkNAti1yDD5eoS+bNXACe0hT0+UoIzn5a34\n' +
        ' xcElXTSdAK/MRjGiLN91G2nWvlbpM5wAEqr5Bl5ealCc6BbWfPxbP46slaE5DfkD\n' +
        ' u0+RkVX06MSSPqzOmEV14ZWKap5C19FpF9o/rY8vtLlCxjWMhtUvvdR4OQfQpEDY\n' +
        ' eTqzCHRnM3+7r3ABAWt9v7cG99bIMEs3sGcMy11HMeaoBpye6vCIP4ghNnoB1hUJ\n' +
        ' D7MD77jzk4Kbf4IzS5omExyMu3AiNZecZX4+1w/527yPhv3s/HB1Gfz0oCUned+6\n' +
        ' b9Kkle+krsQ/EK/4gPcb/Kb1cTcm3HhjaOSYwA+JpApJQ0mrduH34AT5MZJuIPFe\n' +
        ' QheLzQI1d2jmFs11GRC5hc0HBk1WmGm6U8+FBuxCX0ECZPdYeQJjUeWjnNeUoE6a\n' +
        ' 5lytZU4Onk57nUhIMSrx\n' +
        ' =IxZr\n' +
        ' -----END PGP SIGNATURE-----\n\n' +
        'This is the commit message.\n' +
        'It can span multiple lines.\n\n' +
        'And include blank lines internally.';

      const contents: CommitContent[] = [
        { ...BASE_COMMIT_CONTENT, content: gpgSignedCommit },
        {
          ...BASE_COMMIT_CONTENT,
          content: `tree 111\nparent 000\nauthor A1 <a1@e.com> 1744814600 +0200\ncommitter C1 <c1@e.com> 1744814610 +0200\n\nMsg1`,
        },
      ];

      const result = getCommitData(contents);
      expect(result).toHaveLength(2);

      // Check the GPG signed commit data
      const gpgResult = result[0];
      expect(gpgResult.tree).toBe('b4d3c0ffee1234567890abcdef1234567890aabbcc');
      expect(gpgResult.parent).toBe('01dbeef9876543210fedcba9876543210fedcba');
      expect(gpgResult.author).toBe('Test Author');
      expect(gpgResult.committer).toBe('Test Committer');
      expect(gpgResult.authorEmail).toBe('test.author@example.com');
      expect(gpgResult.commitTimestamp).toBe('1744814610');
      expect(gpgResult.message).toBe(
        `This is the commit message.\nIt can span multiple lines.\n\nAnd include blank lines internally.`,
      );

      // Sanity check: the second commit should be the simple commit
      const simpleResult = result[1];
      expect(simpleResult.message).toBe('Msg1');
      expect(simpleResult.parent).toBe('000');
      expect(simpleResult.author).toBe('A1');
      expect(simpleResult.committer).toBe('C1');
      expect(simpleResult.authorEmail).toBe('a1@e.com');
      expect(simpleResult.commitTimestamp).toBe('1744814610');
    });
  });

  describe('parsePacketLines', () => {
    it('should parse multiple valid packet lines correctly and return the correct offset', () => {
      const lines = ['line1 content', 'line2 more content\nwith newline', 'line3'];
      const buffer = createPacketLineBuffer(lines); // Helper adds "0000" at the end
      const expectedOffset = buffer.length; // Should indicate the end of the buffer after flush packet
      const [parsedLines, offset] = parsePacketLines(buffer);

      expect(parsedLines).toEqual(lines);
      expect(offset).toBe(expectedOffset);
    });

    it('should handle an empty input buffer', () => {
      const buffer = Buffer.alloc(0);
      const [parsedLines, offset] = parsePacketLines(buffer);

      expect(parsedLines).toEqual([]);
      expect(offset).toBe(0);
    });

    it('should handle a buffer only with a flush packet', () => {
      const buffer = Buffer.from(FLUSH_PACKET);
      const [parsedLines, offset] = parsePacketLines(buffer);

      expect(parsedLines).toEqual([]);
      expect(offset).toBe(4);
    });

    it('should handle lines with null characters correctly', () => {
      const lines = ['line1\0capability=value', 'line2'];
      const buffer = createPacketLineBuffer(lines);
      const expectedOffset = buffer.length;
      const [parsedLines, offset] = parsePacketLines(buffer);

      expect(parsedLines).toEqual(lines);
      expect(offset).toBe(expectedOffset);
    });

    it('should stop parsing at the first flush packet', () => {
      const lines = ['line1', 'line2'];
      let buffer = createPacketLineBuffer(lines);

      // Add extra data after the flush packet
      const extraData = Buffer.from('extradataafterflush');
      buffer = Buffer.concat([buffer, extraData]);

      const expectedOffset = buffer.length - extraData.length;
      const [parsedLines, offset] = parsePacketLines(buffer);

      expect(parsedLines).toEqual(lines);
      expect(offset).toBe(expectedOffset);
    });

    it('should throw an error if a packet line length exceeds buffer bounds', () => {
      // 000A -> length 10, but actual line length is only 3 bytes
      const invalidLengthBuffer = Buffer.from('000Aabc');
      expect(() => parsePacketLines(invalidLengthBuffer)).toThrow(
        /Invalid packet line length 000A/,
      );
    });

    it('should throw an error for non-hex length prefix (all non-hex)', () => {
      const invalidHexBuffer = Buffer.from('XXXXline');
      expect(() => parsePacketLines(invalidHexBuffer)).toThrow(/Invalid packet line length XXXX/);
    });

    it('should throw an error for non-hex length prefix (non-hex at the end)', () => {
      // Cover the quirk of parseInt returning 0 instead of NaN
      const invalidHexBuffer = Buffer.from('000zline');
      expect(() => parsePacketLines(invalidHexBuffer)).toThrow(/Invalid packet line length 000z/);
    });

    it('should handle buffer ending exactly after a valid line length without content', () => {
      // 0008 -> length 8, but buffer ends after header (no content)
      const incompleteBuffer = Buffer.from('0008');
      expect(() => parsePacketLines(incompleteBuffer)).toThrow(/Invalid packet line length 0008/);
    });

    it('should reject an excessive number of packet lines', () => {
      const lines = ['line1', 'line2', 'line3'];
      const buffer = createPacketLineBuffer(lines);

      expect(() => parsePacketLines(buffer, 2)).toThrow(/Too many packet lines/);
    });
  });

  describe('getTagData', () => {
    it('should parse a valid tag object', () => {
      const content =
        'object 1234567890abcdef1234567890abcdef12345678\n' +
        'type commit\n' +
        'tag v1.0.0\n' +
        'tagger Test Tagger <tagger@example.com> 1234567890 +0000\n\n' +
        'Release v1.0.0';

      const result = getTagData({ type: 4, content } as any);

      expect(result.object).toBe('1234567890abcdef1234567890abcdef12345678');
      expect(result.type).toBe('commit');
      expect(result.tagName).toBe('v1.0.0');
      expect(result.tagger).toBe('Test Tagger');
      expect(result.taggerEmail).toBe('tagger@example.com');
      expect(result.timestamp).toBe('1234567890');
      expect(result.message).toBe('Release v1.0.0');
    });

    it('should parse a tag object with multi-line message', () => {
      const content =
        'object abcdef1234567890abcdef1234567890abcdef12\n' +
        'type commit\n' +
        'tag v2.0.0\n' +
        'tagger Releaser <releaser@example.com> 9876543210 +0100\n\n' +
        'Release v2.0.0\n\nThis release includes:\n- Feature A\n- Bug fix B';

      const result = getTagData({ type: 4, content } as any);

      expect(result.tagName).toBe('v2.0.0');
      expect(result.tagger).toBe('Releaser');
      expect(result.taggerEmail).toBe('releaser@example.com');
      expect(result.message).toBe(
        'Release v2.0.0\n\nThis release includes:\n- Feature A\n- Bug fix B',
      );
    });

    it('should throw if tagger line is missing', () => {
      const content =
        'object 1234567890abcdef1234567890abcdef12345678\n' +
        'type commit\n' +
        'tag v1.0.0\n\n' +
        'Release without tagger';

      expect(() => getTagData({ type: 4, content } as any)).toThrow(
        'Invalid tag object: no tagger line',
      );
    });

    it('should throw if object line is missing', () => {
      const content =
        'type commit\n' +
        'tag v1.0.0\n' +
        'tagger Test Tagger <tagger@example.com> 1234567890 +0000\n\n' +
        'Message';

      expect(() => getTagData({ type: 4, content } as any)).toThrow('Invalid tag object');
    });

    it('should throw if tag name is missing', () => {
      const content =
        'object 1234567890abcdef1234567890abcdef12345678\n' +
        'type commit\n' +
        'tagger Test Tagger <tagger@example.com> 1234567890 +0000\n\n' +
        'Message';

      expect(() => getTagData({ type: 4, content } as any)).toThrow('Invalid tag object');
    });
  });
});

// Tests for isValidGitObjectId, which validates commit IDs parsed from push
// requests. Covers valid object IDs and the malformed inputs that must be
// rejected (wrong length, non-hex, wrong case, embedded separators, anchors).
describe('isValidGitObjectId', () => {
  it('accepts a valid 40-character hex string', () => {
    expect(isValidGitObjectId('a'.repeat(40))).toBe(true);
  });

  it('accepts the all-zeros commit hash', () => {
    expect(isValidGitObjectId('0'.repeat(40))).toBe(true);
  });

  it('rejects a too-short string', () => {
    expect(isValidGitObjectId('a'.repeat(39))).toBe(false);
  });

  it('rejects a too-long string', () => {
    expect(isValidGitObjectId('a'.repeat(41))).toBe(false);
  });

  it('rejects a non-hex character', () => {
    expect(isValidGitObjectId('g'.repeat(40))).toBe(false);
  });

  it('rejects uppercase hex', () => {
    expect(isValidGitObjectId('A'.repeat(40))).toBe(false);
  });

  it('rejects a value with a trailing newline', () => {
    expect(isValidGitObjectId('a'.repeat(40) + '\n')).toBe(false);
  });

  it('rejects a path traversal payload', () => {
    expect(isValidGitObjectId('../../mnt/evidence/x')).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(isValidGitObjectId('')).toBe(false);
  });

  it('rejects a value with a leading newline', () => {
    expect(isValidGitObjectId('\n' + 'a'.repeat(40))).toBe(false);
  });

  it('rejects a slash embedded within 40 characters', () => {
    expect(isValidGitObjectId('a'.repeat(20) + '/' + 'a'.repeat(19))).toBe(false);
  });

  it('accepts a realistic mixed-hex commit hash', () => {
    expect(isValidGitObjectId('3f2a1b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a')).toBe(true);
  });
});
