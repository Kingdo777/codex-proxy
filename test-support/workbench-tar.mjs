import { gzipSync } from 'node:zlib';

export function tarEntry(name, contents = '', type = '0', options = {}) {
  const data = Buffer.from(contents);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(options.executable ? '0000755' : '0000644', 100, 8);
  header.write('0000000', 108, 8);
  header.write('0000000', 116, 8);
  header.write((options.size ?? data.length).toString(8).padStart(11, '0'), 124, 12);
  header.write('00000000000', 136, 12);
  header.fill(32, 148, 156);
  header.write(type, 156, 1);
  if (options.link) header.write(options.link, 157, 100);
  header.write('ustar\0', 257, 6);
  if (options.prefix) header.write(options.prefix, 345, 155);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)]);
}

export function tgz(rows) {
  return gzipSync(Buffer.concat([...rows, Buffer.alloc(1024)]));
}
