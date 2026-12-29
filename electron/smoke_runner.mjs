import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');

const env = {
  ...process.env,
  ECS_SMOKE_TEST: '1',
  PORT: '0',
  ECS_REMOTE_TCP_PORT: '0'
};
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronPath, ['.', '--disable-gpu', '--no-sandbox'], {
  cwd: APP_ROOT,
  env,
  stdio: ['ignore', 'pipe', 'pipe']
});

let out = '';
child.stdout.on('data', (d) => {
  const s = d.toString();
  out += s;
  process.stdout.write(s);
});
child.stderr.on('data', (d) => {
  process.stderr.write(d.toString());
});

const timeout = setTimeout(() => {
  console.error('❌ Electron smoke test timed out');
  child.kill('SIGKILL');
  process.exit(1);
}, 60000);

child.on('exit', (code) => {
  clearTimeout(timeout);
  if (code === 0 && out.includes('ELECTRON_SMOKE_TEST_OK')) {
    console.log('✅ ELECTRON DESKTOP FRAMEWORK VERIFIED');
    process.exit(0);
  } else {
    console.error(`❌ Electron exited with code ${code}`);
    process.exit(code || 1);
  }
});
