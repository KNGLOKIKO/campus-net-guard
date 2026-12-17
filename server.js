// 家宽自由第二入口（Render 免费档）：VLESS-over-WS -> URnetwork CONNECT。
// 与 CF Worker home-line-relay 同协议、同 uuid 路由，指向同一批家宽出口。
// 配置经环境变量 HOME_CONFIG_JSON 注入（finalize_multi 的 cfg 同构：
// {lines:[{id,name,uuid,ur_host,ur_port,ur_token,tls_proxy}]}），
// 或启动时从 CONFIG_URL 拉取。凭据只在平台环境变量里，不进仓库。
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { WebSocketServer } from 'ws';

let cfg = {};
try { cfg = JSON.parse(process.env.HOME_CONFIG_JSON || '{}'); } catch {}
async function refresh() {
  if (!process.env.CONFIG_URL) return;
  try {
    const r = await fetch(process.env.CONFIG_URL);
    if (r.ok) cfg = await r.json();
  } catch {}
}
await refresh();
setInterval(refresh, 5 * 60 * 1000);

const norm = u => String(u || '').replaceAll('-', '').toLowerCase();
function linesOf(c) {
  const out = [], seen = new Set();
  for (const l of c.lines || []) {
    if (!l.uuid || seen.has(norm(l.uuid))) continue;
    seen.add(norm(l.uuid)); out.push(l);
  }
  return out;
}

function dialUR(line, host, port) {
  return new Promise((resolve, reject) => {
    const sock = line.tls_proxy
      ? tls.connect({ host: line.ur_host, port: line.ur_port, servername: line.ur_host })
      : net.connect({ host: line.ur_host, port: line.ur_port });
    let buf = Buffer.alloc(0), done = false;
    sock.on('error', e => { if (!done) reject(e); });
    sock.on(line.tls_proxy ? 'secureConnect' : 'connect', () => {
      const auth = Buffer.from(line.ur_token + ':').toString('base64');
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Authorization: Basic ${auth}\r\nProxy-Connection: Keep-Alive\r\n\r\n`);
    });
    sock.on('data', d => {
      if (done) return;
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const status = buf.slice(0, idx).toString().split('\r\n')[0];
      if (!status.includes(' 200')) { sock.destroy(); return reject(new Error('CONNECT ' + status)); }
      done = true;
      resolve({ sock, rest: buf.slice(idx + 4) });
    });
  });
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.end('ok home-line entry2'); return; }
  res.writeHead(404); res.end('home-line entry2');
});
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', ws => {
  let remote = null, vlessDone = false;
  const queue = [];
  ws.on('message', async raw => {
    try {
      const data = Buffer.from(raw);
      if (!vlessDone) {
        vlessDone = true;
        const uuid = data.slice(1, 17).toString('hex');
        const line = linesOf(cfg).find(l => norm(l.uuid) === uuid);
        if (!line) { ws.close(1008, 'bad uuid'); return; }
        let i = 17; i += 1 + data[i]; i += 1; // addon + cmd
        const port = data.readUInt16BE(i); i += 2;
        const atyp = data[i]; i += 1; let host = '';
        if (atyp === 1) { host = [...data.slice(i, i + 4)].join('.'); i += 4; }
        else if (atyp === 2) { const l = data[i]; i += 1; host = data.slice(i, i + l).toString(); i += l; }
        else if (atyp === 3) { const p = []; for (let k = 0; k < 8; k++) { p.push(data.readUInt16BE(i).toString(16)); i += 2; } host = p.join(':'); }
        const payload = data.slice(i);
        ws.send(Buffer.from([data[0], 0]));
        const dialed = await dialUR(line, host, port);
        remote = dialed.sock;
        if (dialed.rest.length) ws.send(dialed.rest);
        remote.on('data', d => { if (ws.readyState === 1) ws.send(d); });
        remote.on('close', () => { try { ws.close(); } catch {} });
        remote.on('error', () => { try { ws.close(); } catch {} });
        if (payload.length) remote.write(payload);
        for (const q of queue) remote.write(q);
        queue.length = 0;
      } else if (remote) remote.write(data);
      else queue.push(data);
    } catch { try { ws.close(1011); } catch {} }
  });
  ws.on('close', () => { try { remote?.destroy(); } catch {} });
});
server.listen(process.env.PORT || 10000, () =>
  console.log('entry2 listening', process.env.PORT || 10000, 'lines', linesOf(cfg).length));
