import { lstat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { addAbortSignal, Readable } from 'node:stream';
import { createZstdDecompress } from 'node:zlib';

const tailBytes = 512 * 1024;
const lineLimit = 128 * 1024;
const transferLimit = 4 * 1024 * 1024;

export function contextUsage(used, limit) {
  if (!Number.isSafeInteger(used) || used < 0) return null;
  return {used, limit:Number.isSafeInteger(limit) && limit > 0 ? limit : null};
}

export function rolloutPath(thread) {
  if (!/^[\da-f-]{36}$/i.test(thread.id) || typeof thread.path !== 'string') return null;
  const path = thread.path.replaceAll('\\', '/').replace(/\.zst$/, '');
  return /^(?:\/|[a-z]:\/)/i.test(path) && !path.split('/').includes('..') &&
    /\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/i.test(path) &&
    path.endsWith('-' + thread.id + '.jsonl') ? thread.path : null;
}

function readRecord(line, truncated, snapshot) {
  if (!line.includes('"token_count"') && !line.includes('"compacted"') && !line.includes('"turn_context"')) return;
  if (truncated) {
    // A compaction record can contain the entire replacement history. Its native
    // top-level type is at the front; embedded message text cannot match this prefix.
    if (/^\s*\{\s*(?:"timestamp"\s*:\s*"[^"]*"\s*,\s*)?"type"\s*:\s*"compacted"\s*[,}]/.test(line.toString('utf8'))) snapshot.usage = null;
    return;
  }
  let row;
  try { row = JSON.parse(line); } catch { return; }
  if (row?.type === 'compacted') snapshot.usage = null;
  if (row?.type === 'turn_context' && typeof row.payload?.model === 'string' && row.payload.model.trim()) snapshot.model = row.payload.model;
  if (row?.type === 'event_msg' && row.payload?.type === 'token_count' && row.payload.info) {
    const info = row.payload.info;
    snapshot.usage = contextUsage(info.last_token_usage?.total_tokens, info.model_context_window);
  }
}

async function scan(stream, skipFirst = false) {
  const snapshot = {}; // undefined: no sample seen; null: an explicit reset or an unknown measurement
  let saved = [], length = 0, truncated = false;
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const take = Math.min(end - start, lineLimit - length);
      if (!skipFirst && take) {
        saved.push(chunk.subarray(start, start + take));
        length += take;
      }
      if (take < end - start) truncated = true;
      if (newline < 0) break;
      if (!skipFirst && length) readRecord(Buffer.concat(saved, length), truncated, snapshot);
      saved = []; length = 0; truncated = false; skipFirst = false;
      start = newline + 1;
    }
  }
  if (!skipFirst && length) readRecord(Buffer.concat(saved, length), truncated, snapshot);
  return snapshot;
}

async function localContext(path, needModel) {
  const info = await lstat(path);
  if (!info.isFile()) return {};
  const signal = AbortSignal.timeout(10_000);
  if (path.endsWith('.zst')) return scan(createReadStream(path,{signal}).compose(addAbortSignal(signal,createZstdDecompress())));
  if (info.size > tailBytes) {
    const sample = await scan(createReadStream(path,{start:info.size-tailBytes, signal}), true);
    if (sample.usage !== undefined && (!needModel || sample.model)) return sample;
  }
  return scan(createReadStream(path,{signal}));
}

// Remote app-server fs/readFile has no range support. Scan on the Linux host
// when its file size is unknown or large. Only the numeric sample and model
// are returned. Keep the pathname separate from code and use existing codecs.
const remoteReader = String.raw`import json, os, re, shutil, subprocess, sys
from contextlib import ExitStack

def scan(stream, skip_first=False):
    sample = {}
    while True:
        prefix = stream.readline(${lineLimit})
        if not prefix: break
        part = prefix
        truncated = False
        while part and not part.endswith(b'\n'):
            part = stream.readline(${lineLimit})
            if part: truncated = True
        if skip_first:
            skip_first = False
            continue
        if not any(tag in prefix for tag in (b'"token_count"', b'"compacted"', b'"turn_context"')): continue
        if truncated:
            if re.match(br'^\s*\{\s*(?:"timestamp"\s*:\s*"[^"]*"\s*,\s*)?"type"\s*:\s*"compacted"\s*[,}]', prefix):
                sample['usage'] = None
            continue
        try: row = json.loads(prefix)
        except (ValueError, UnicodeError): continue
        if not isinstance(row, dict): continue
        kind = row.get('type')
        if kind == 'compacted': sample['usage'] = None
        p = row.get('payload')
        if not isinstance(p, dict): continue
        if kind == 'turn_context' and isinstance(p.get('model'),str) and p['model'].strip(): sample['model'] = p['model']
        if kind == 'event_msg' and p.get('type') == 'token_count' and isinstance(p.get('info'),dict):
            info = p['info']
            sample['usage'] = [(info.get('last_token_usage') or {}).get('total_tokens'), info.get('model_context_window')]
    return sample

need_model, path = sys.argv[1:]
with ExitStack() as stack:
    if os.path.islink(path) or not os.path.isfile(path): sys.exit(1)
    if path.endswith('.zst'):
        try:
            from compression import zstd
            stream = stack.enter_context(zstd.open(path, 'rb'))
        except ImportError:
            try:
                import zstandard
                stream = stack.enter_context(zstandard.open(path, 'rb'))
            except ImportError:
                if shutil.which('zstd'):
                    command = ['zstd', '-qdc', '--', path]
                elif shutil.which('node'):
                    decode = "require('node:stream').pipeline(require('node:fs').createReadStream(process.argv[1]),require('node:zlib').createZstdDecompress(),process.stdout,e=>{if(e)process.exitCode=1})"
                    command = ['node', '-e', decode, path]
                else:
                    print(json.dumps({'size': os.path.getsize(path)}))
                    sys.exit(0)
                proc = stack.enter_context(subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL))
                stream = stack.enter_context(proc.stdout)
        sample = scan(stream)
        if 'proc' in locals() and proc.wait() != 0: sample = {'size': os.path.getsize(path)}
    else:
        stream = stack.enter_context(open(path, 'rb'))
        size = os.fstat(stream.fileno()).st_size
        if size > ${tailBytes}:
            stream.seek(size - ${tailBytes})
            sample = scan(stream, True)
        if size <= ${tailBytes} or 'usage' not in sample or (need_model == 'yes' and not sample.get('model')):
            stream.seek(0)
            sample = scan(stream)
    print(json.dumps(sample))`;

async function fetchFileContext(client, path) {
  const { dataBase64 } = await client.request('fs/readFile', {path}, 5000);
  if (typeof dataBase64 !== 'string' || dataBase64.length > 4 * Math.ceil(transferLimit / 3)) return {};
  const stream = Readable.from([Buffer.from(dataBase64, 'base64')]);
  return scan(path.endsWith('.zst') ? stream.compose(addAbortSignal(AbortSignal.timeout(10_000),createZstdDecompress())) : stream);
}

async function remoteContext(client, path, needModel) {
  const info = await client.request('fs/getMetadata', {path}, 3000);
  if (!info.isFile || info.isSymlink) return {};
  const unix = client.serverInfo.platformFamily === 'unix';
  const small = Number.isSafeInteger(info.sizeBytes) && info.sizeBytes >= 0 && info.sizeBytes <= (unix ? tailBytes : transferLimit);
  if (small) return fetchFileContext(client,path);
  if (!unix) return {};
  const result = await client.request('command/exec', {
    command:['/usr/bin/python3','-I','-c',remoteReader,needModel ? 'yes' : 'no',path],
    timeoutMs:8000, outputBytesCap:1024,
  }, 9000).catch(() => null);
  if (!result || result.exitCode !== 0 || !result.stdout.trim()) {
    // A host may have no Python executable or may disable command/exec.
    if (path.endsWith('.zst') && Number.isSafeInteger(info.sizeBytes) && info.sizeBytes >= 0 && info.sizeBytes <= transferLimit) {
      return fetchFileContext(client,path);
    }
    return {};
  }
  const data = JSON.parse(result.stdout);
  if (Number.isSafeInteger(data.size) && data.size >= 0 && data.size <= transferLimit) return fetchFileContext(client,path);
  return {usage:Array.isArray(data.usage) ? contextUsage(...data.usage) : null, model:typeof data.model === 'string' ? data.model : null};
}

export async function readRolloutContext(client, path, needModel) {
  const read = file => client.localRollouts ? localContext(file,needModel) : remoteContext(client,file,needModel);
  try { return await read(path); }
  catch (error) {
    // Codex's idle-rollout compression leaves thread/read pointing to the original
    // .jsonl file. If a thread is reopened, its plain sibling may reappear instead.
    if (error.code !== 'ENOENT' && !/no such file|cannot find the (?:file|path)|os error (?:2|3)\b/i.test(error.message)) throw error;
    return read(path.endsWith('.zst') ? path.slice(0,-4) : path + '.zst');
  }
}
