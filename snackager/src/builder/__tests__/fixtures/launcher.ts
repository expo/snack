// Plays the launcher and the sandboxed bundler in runBundler's tests
import { spawn } from 'node:child_process';
import { readSync, writeSync } from 'node:fs';
import process from 'node:process';

switch (process.argv[2]) {
  case 'fail-with-request':
    readFrame();
    // Fail while a registry request is outstanding, once the test has broken stdin
    process.on('SIGUSR2', () => {
      writeFrame({ type: 'pkg', id: 1, name: 'node_modules', spec: '*' });
      writeFrame({
        type: 'error',
        name: 'UnbundleablePackageError',
        message: 'Unexpected tar root in entry: fixture v1/',
        retryable: false,
      });
      process.exit(0);
    });
    process.stderr.write('stopped reading\n');
    setTimeout(() => process.exit(2), 20_000);
    break;
  case 'hold-pipes': {
    readFrame();
    // Keep stdout and stderr open in another process, as the sandbox does after its launcher dies
    const holder = spawn('sleep', ['30'], { stdio: ['ignore', 'inherit', 'inherit'] });
    process.stderr.write(JSON.stringify({ holder: holder.pid }) + '\n');
    setTimeout(() => process.exit(2), 20_000);
    break;
  }
}

function readFrame(): void {
  const lengths = readExactly(8);
  readExactly(lengths.readUInt32BE() + lengths.readUInt32BE(4));
}

function readExactly(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let offset = 0; offset < size; ) {
    const read = readSync(0, buffer, offset, size - offset, null);
    if (!read) {
      process.exit(3);
    }
    offset += read;
  }
  return buffer;
}

function writeFrame(header: object): void {
  const json = Buffer.from(JSON.stringify(header));
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(json.length);
  writeSync(1, Buffer.concat([lengths, json]));
}
