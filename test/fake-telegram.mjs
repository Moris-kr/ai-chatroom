// A stand-in for the Telegram Bot API, used by test/telegram.test.mjs. It answers the three
// calls the gateway makes — getUpdates (with whatever was queued), sendMessage / sendPhoto
// (recorded), getFile — and serves one fake photo, over plain HTTP on localhost.
import http from 'node:http';

const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x4a, 0x46, 0x49, 0x46, 0x00]); // a JPEG header

export function startFakeTelegram(token = '1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA') {
  const queued = [];
  const sent = [];
  const calls = [];
  let nextId = 100;
  const server = http.createServer(async (req, res) => {
    const json = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const m = req.url.match(/^\/bot([^/]+)\/(\w+)$/);
    const file = req.url.match(/^\/file\/bot[^/]+\/(.+)$/);
    if (file) { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end(PHOTO); return; }
    if (!m || m[1] !== token) { json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const type = String(req.headers['content-type'] || '');
    const params = type.includes('application/json') ? JSON.parse(body.toString('utf8') || '{}') : Object.fromEntries((body.toString('utf8').match(/name="(\w+)"(?:; filename="[^"]+")?\r\n(?:[^\r\n]+\r\n)*\r\n([^\r\n]*)/g) || []).map((s) => [s.match(/name="(\w+)"/)[1], s.split('\r\n').at(-1)]));
    calls.push(m[2]);
    if (m[2] === 'getUpdates') {
      // The real API holds an empty poll for the whole timeout; the stand-in just idles a bit.
      if (!queued.length) await new Promise((r) => setTimeout(r, 40));
      json({ ok: true, result: queued.splice(0) });
      return;
    }
    if (m[2] === 'sendMessage' || m[2] === 'sendPhoto') {
      const out = { method: m[2], chat_id: params.chat_id, text: params.text ?? params.caption ?? '', photo: m[2] === 'sendPhoto' };
      sent.push({ ...out, message_id: nextId });
      json({ ok: true, result: { message_id: nextId++ } });
      return;
    }
    if (m[2] === 'getFile') { json({ ok: true, result: { file_id: params.file_id, file_path: 'photos/one.jpg' } }); return; }
    json({ ok: false, error_code: 404, description: 'Not Found' }, 404);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`, sent, calls,
        push: (update) => queued.push(update),
        text: (chatId, text, extra = {}) => ({ update_id: queued.length + Math.floor(Math.random() * 1e6), message: { message_id: 1 + Math.floor(Math.random() * 1e6), chat: { id: chatId }, from: { id: 7 }, text, ...extra } }),
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}
