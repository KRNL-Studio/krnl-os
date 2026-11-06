/* A release archive as krnld's update reads it (krnld/src/update.rs, `unpack`): one gzip member
 * holding one POSIX tar file, `krnld`, as `tar --format=ustar -czf ARCHIVE -C DIR krnld` makes it.
 * Anything two readers could read differently is refused rather than read one way: a pax or GNU
 * header (krnld's tar reader passes pax headers over, while one that honours them would see another
 * size or name), a second gzip member (krnld reads the first alone, gunzip all of them), or bytes
 * past the end. So the krnld this finds is the one krnld's update would install.
 *
 *   node krnl/tools/krnld-archive.mjs ARCHIVE OUT
 *
 * writes that krnld to OUT, runnable, for the release's runs to run (krnld-release.yml).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

// krnld's update's own bounds (ARCHIVE_MAX, UNPACKED_MAX).
const ARCHIVE_MAX = 256 << 20;
const UNPACKED_MAX = ARCHIVE_MAX + (1 << 20);

/** The one krnld in `bytes`, within the same bounds as krnld's update. */
export function krnldIn(bytes, name) {
  const refuse = (why) => { throw new Error(`${name} ${why}`); };
  if (bytes.length > ARCHIVE_MAX) refuse(`is larger than ${ARCHIVE_MAX} bytes`);
  if (bytes.length < 10 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) refuse('is not gzipped');
  if (bytes[2] !== 8) refuse('has a gzip method other than deflate');
  const flags = bytes[3];
  if (flags & 0xe0) refuse('has reserved gzip flags set');
  let at = 10;
  if (flags & 4) {
    if (at + 2 > bytes.length) refuse('has a truncated gzip header');
    const length = bytes.readUInt16LE(at);
    at += 2 + length;
    if (at > bytes.length) refuse('has a truncated gzip header');
  }
  for (const flag of [8, 16]) {
    if (!(flags & flag)) continue;
    const end = bytes.indexOf(0, at);
    if (end === -1) refuse('has a truncated gzip header');
    at = end + 1;
  }
  if (flags & 2) {
    if (at + 2 > bytes.length) refuse('has a truncated gzip header');
    if (bytes.readUInt16LE(at) !== (crc32(bytes.subarray(0, at)) & 0xffff)) refuse('has a bad gzip header checksum');
    at += 2;
  }

  // gunzip reads later members too, while krnld reads only the first one.
  let inflated;
  try {
    inflated = inflateRawSync(bytes.subarray(at), { info: true, maxOutputLength: UNPACKED_MAX });
  } catch (e) {
    if (e.code === 'ERR_BUFFER_TOO_LARGE') refuse(`unpacks to more than ${UNPACKED_MAX} bytes`);
    refuse('has a damaged gzip stream');
  }
  const tar = inflated.buffer;
  at += inflated.engine.bytesWritten;
  if (at + 8 > bytes.length) refuse('has a truncated gzip trailer');
  if (bytes.readUInt32LE(at) !== crc32(tar)) refuse('has a bad gzip checksum');
  if (bytes.readUInt32LE(at + 4) !== tar.length % 2 ** 32) refuse('has a bad gzip size');
  if (at + 8 !== bytes.length) refuse('holds more than one gzip member or trailing bytes');

  if (tar.length < 512 || tar.length % 512 !== 0) refuse('has an incomplete tar block');
  if (tar.subarray(0, 512).every((b) => b === 0)) refuse('has no krnld in it');
  const text = (from, to) => tar.subarray(from, to).toString('latin1').replace(/\0.*$/s, '');
  const octal = (from, to, what) => {
    const field = tar.subarray(from, to).toString('latin1');
    if (!/^ *[0-7]+[ \0]*$/.test(field)) refuse(`has a tar ${what} that is not octal`);
    return parseInt(field.trimStart(), 8);
  };
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : tar[i];
  if (octal(148, 156, 'checksum') !== checksum) refuse('has a bad tar header checksum');
  const kind = String.fromCharCode(tar[156]);
  if (kind === 'x' || kind === 'g') refuse("has a pax header: krnld's update would read it differently");
  if (kind !== '0' && kind !== '\0') {
    const kinds = { '1': 'hard link', '2': 'symbolic link', '3': 'character device', '4': 'block device', '5': 'directory', '6': 'FIFO', '7': 'contiguous file', L: 'GNU long name', K: 'GNU long link' };
    refuse(`has a ${kinds[kind] ?? JSON.stringify(kind)} entry: krnld's update would read it differently`);
  }
  if (tar.toString('latin1', 257, 265) !== 'ustar\0' + '00') refuse('is not a POSIX tar');
  const path = text(0, 100);
  const prefix = text(345, 500);
  if (prefix || !['krnld', './krnld'].includes(path)) refuse(`holds ${prefix ? `${prefix}/${path}` : path}: krnld's update takes an archive holding krnld alone`);
  if (!tar.subarray(345, 500).every((b) => b === 0)) refuse('has a non-empty tar prefix');
  const size = octal(124, 136, 'size');
  if (size === 0) refuse('holds an empty krnld');
  if (size > ARCHIVE_MAX) refuse(`holds a krnld larger than ${ARCHIVE_MAX} bytes`);
  if (512 + size > tar.length) refuse('has krnld data running past the end of its tar');
  const end = 512 + Math.ceil(size / 512) * 512;
  for (let i = end; i < tar.length; i += 512) {
    if (tar.subarray(i, i + 512).every((b) => b === 0)) continue;
    const looksLikeHeader = text(i + 257, i + 262) === 'ustar';
    const prefix = looksLikeHeader && tar[i + 262] === 0 ? text(i + 345, i + 500) : '';
    const path = looksLikeHeader ? text(i, i + 100) : 'another entry';
    refuse(`holds ${prefix ? `${prefix}/${path}` : path}: krnld's update takes an archive holding krnld alone`);
  }
  if (tar.length - end < 1024) refuse('has fewer than two tar end blocks');
  return tar.subarray(512, 512 + size);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw new Error('usage: krnld-archive.mjs ARCHIVE OUT');
    const [archive, out] = process.argv.slice(2);
    const binary = krnldIn(readFileSync(archive), basename(archive));
    writeFileSync(out, binary, { flag: 'wx', mode: 0o755 });
    console.log(`${basename(archive)}: krnld, ${binary.length} bytes, to ${out}`);
  } catch (e) {
    console.error(`krnld-archive: ${e.message}`);
    process.exit(1);
  }
}
