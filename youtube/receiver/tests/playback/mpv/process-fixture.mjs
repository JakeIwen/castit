import { createServer } from 'node:net';

const socketPath = process.argv.find(arg => arg.startsWith('--input-ipc-server=')).split('=')[1];
let loaded;
let action = process.env.FIXTURE_ACTION || 'load';
const server = createServer(socket => {
  socket.setEncoding('utf8');
  let buffer = '';
  socket.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const { command, request_id } = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (command[0] === 'quit') process.exit(0);
      if (command[0] === 'set_property' && command[1] === 'fixture-action') action = command[2];
      if (command[0] === 'loadfile') loaded = command;
      if (command[0] === 'loadfile' && action === 'timeout') continue;
      if (command[0] === 'loadfile' && action === 'private-error') {
        socket.write(`${JSON.stringify({ request_id, error: 'private https://media.invalid/video' })}\n`);
        continue;
      }
      socket.write(`${JSON.stringify({ request_id, error: 'success', data: loaded })}\n`);
      if (command[0] !== 'loadfile' || action === 'hold') continue;
      if (action === 'disconnect') { socket.destroy(); continue; }
      const endedWithError = { event: 'end-file', reason: 'error' };
      const fileLoaded = { event: 'file-loaded' };
      const events = action === 'load-then-error' ? [fileLoaded, endedWithError]
        : [action === 'error' ? endedWithError : fileLoaded];
      socket.write(events.map(event => `${JSON.stringify(event)}\n`).join(''));
    }
  });
});
if (process.env.FIXTURE_SIGNAL === '1') process.kill(process.pid, 'SIGKILL');
if (process.env.FIXTURE_EXIT === '1') process.exit(1);
if (process.env.FIXTURE_NEVER_LISTEN !== '1') {
  setTimeout(() => server.listen(socketPath), Number(process.env.FIXTURE_LISTEN_DELAY || 0));
} else {
  setInterval(() => {}, 1000);
}
