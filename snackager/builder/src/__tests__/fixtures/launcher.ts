// Plays the launcher and the sandboxed bundler in runBundler's tests
import { spawn } from 'node:child_process';
import { readSync, writeSync } from 'node:fs';
import process from 'node:process';

const scenario = process.argv[2];
switch (scenario) {
  case 'build':
  case 'exit-after-build':
  case 'killed-after-build':
    // Answer with a bundle that holds the job as received
    writeFrame({ type: 'file', platform: 'ios', path: 'bundle.js' }, readFrame());
    writeFrame({ type: 'done', sdkDependent: false });
    if (scenario === 'killed-after-build') {
      process.kill(process.pid, 'SIGKILL');
    }
    process.exit(scenario === 'build' ? 0 : 2);
    break;
  case 'killed':
    readFrame();
    process.kill(process.pid, 'SIGKILL');
    break;
  case 'wait':
    readFrame();
    process.stderr.write('waiting\n');
    setTimeout(() => process.exit(2), 20_000);
    break;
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

// Read one message from stdin, and return its body
function readFrame(): Buffer {
  const lengths = readExactly(8);
  const headerSize = lengths.readUInt32BE();
  return readExactly(headerSize + lengths.readUInt32BE(4)).subarray(headerSize);
}

function readExactly(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const read = readSync(0, buffer, offset, size - offset, null);
    if (!read) {
      process.exit(3);
    }
    offset += read;
  }
  return buffer;
}

function writeFrame(header: object, body: Buffer = Buffer.alloc(0)): void {
  const json = Buffer.from(JSON.stringify(header));
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(json.length);
  lengths.writeUInt32BE(body.length, 4);
  writeSync(1, Buffer.concat([lengths, json, body]));
}
