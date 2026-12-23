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

import { PACKET_SIZE } from '../constants';

/** Maximum pkt-lines accepted from a single receive-pack / protocol buffer. */
export const MAX_PACKET_LINES = 100_000;

/**
 * Parses the packet lines from a buffer, keeping each payload as raw bytes.
 * Also returns the offset immediately following the parsed lines (including the flush packet).
 * @param {Buffer} buffer - The buffer containing the packet data.
 * @param {number} [maxLines] - Maximum number of pkt-lines to accept.
 * @return {[Buffer[], number]} An array containing the parsed lines and the offset after the last parsed line/flush packet.
 */
export const parsePacketBuffers = (
  buffer: Buffer,
  maxLines = MAX_PACKET_LINES,
): [Buffer[], number] => {
  if (typeof buffer === 'string' || Array.isArray(buffer) || !Buffer.isBuffer(buffer)) {
    throw new Error('parsePacketBuffers expected a Buffer');
  }
  const lines: Buffer[] = [];
  let offset = 0;

  while (offset + PACKET_SIZE <= buffer.length) {
    const lengthHex = buffer.toString('utf8', offset, offset + PACKET_SIZE);
    const length = Number(`0x${lengthHex}`);

    // Prevent non-hex characters from causing issues
    if (isNaN(length) || length < 0) {
      throw new Error(`Invalid packet line length ${lengthHex} at offset ${offset}`);
    }

    // length of 0 indicates flush packet (0000)
    if (length === 0) {
      offset += PACKET_SIZE; // Include length of the flush packet
      break;
    }

    // Make sure we don't read past the end of the buffer
    if (offset + length > buffer.length) {
      throw new Error(`Invalid packet line length ${lengthHex} at offset ${offset}`);
    }

    if (lines.length >= maxLines) {
      throw new Error(`Too many packet lines (limit ${maxLines})`);
    }

    lines.push(buffer.subarray(offset + PACKET_SIZE, offset + length));
    offset += length; // Move offset to the start of the next line's length prefix
  }
  return [lines, offset];
};

/**
 * Parses the packet lines from a buffer into an array of strings.
 * Also returns the offset immediately following the parsed lines (including the flush packet).
 * @param {Buffer} buffer - The buffer containing the packet data.
 * @param {number} [maxLines] - Maximum number of pkt-lines to accept.
 * @return {[string[], number]} An array containing the parsed lines and the offset after the last parsed line/flush packet.
 */
export const parsePacketLines = (
  buffer: Buffer,
  maxLines = MAX_PACKET_LINES,
): [string[], number] => {
  const [lines, offset] = parsePacketBuffers(buffer, maxLines);
  return [lines.map((line) => line.toString('utf8')), offset];
};
