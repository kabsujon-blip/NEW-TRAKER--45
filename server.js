const net = require('net');
const https = require('https');
const http = require('http');

const TCP_PORT = process.env.TCP_PORT || 8808;
const BASE44_WEBHOOK = process.env.BASE44_WEBHOOK;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';

// Active device sessions: phoneNo -> socket
const sessions = {};

// ── JT808 Frame Parser ───────────────────────────────────────
function unescape808(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x7d && buf[i+1] === 0x02) { out.push(0x7e); i++; }
    else if (buf[i] === 0x7d && buf[i+1] === 0x01) { out.push(0x7d); i++; }
    else out.push(buf[i]);
  }
  return Buffer.from(out);
}

function escape808(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x7e) { out.push(0x7d, 0x02); }
    else if (buf[i] === 0x7d) { out.push(0x7d, 0x01); }
    else out.push(buf[i]);
  }
  return Buffer.from(out);
}

function calcChecksum(buf) {
  let cs = 0;
  for (const b of buf) cs ^= b;
  return cs;
}

function bcdToPhone(buf) {
  return Buffer.from(buf).toString('hex').replace(/^0+/, '') || '0';
}

function bcdToDate(buf) {
  const h = Buffer.from(buf).toString('hex');
  return `20${h[0]}${h[1]}-${h[2]}${h[3]}-${h[4]}${h[5]} ${h[6]}${h[7]}:${h[8]}${h[9]}:${h[10]}${h[11]}`;
}

function parseFrame(raw) {
  // raw excludes 0x7E markers, already unescaped
  const msgId  = raw.readUInt16BE(0);
  const attr   = raw.readUInt16BE(2);
  const phone  = bcdToPhone(raw.slice(4, 10));
  const serial = raw.readUInt16BE(10);
  const bodyLen = attr & 0x3FF;
  const body   = raw.slice(12, 12 + bodyLen);
  return { msgId, phone, serial, body };
}

// ── Message Handlers ─────────────────────────────────────────
function buildReply(msgId, phone, serial, resultCode = 0) {
  // Generic platform reply 0x8001
  const phoneHex = phone.padStart(12, '0');
  const phoneBuf = Buffer.from(phoneHex, 'hex');
  const body = Buffer.alloc(5);
  body.writeUInt16BE(serial, 0);
  body.writeUInt16BE(msgId, 2);
  body.writeUInt8(resultCode, 4);

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8001, 0);
  header.writeUInt16BE(body.length, 2);
  phoneBuf.copy(header, 4);
  header.writeUInt16BE(Math.floor(Math.random() * 65535), 10);

  const frame = Buffer.concat([header, body]);
  const cs = calcChecksum(frame);
  const payload = Buffer.concat([escape808(frame), Buffer.from([cs])]);
  return Buffer.concat([Buffer.from([0x7e]), payload, Buffer.from([0x7e])]);
}

function buildRegisterReply(serial, phone, authCode = 'AUTH123') {
  // 0x8100 register reply
  const phoneHex = phone.padStart(12, '0');
  const phoneBuf = Buffer.from(phoneHex, 'hex');
  const authBuf = Buffer.from(authCode, 'ascii');
  const body = Buffer.alloc(3 + authBuf.length);
  body.writeUInt16BE(serial, 0);
  body.writeUInt8(0, 2); // success
  authBuf.copy(body, 3);

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8100, 0);
  header.writeUInt16BE(body.length, 2);
  phoneBuf.copy(header, 4);
  header.writeUInt16BE(1, 10);

  const frame = Buffer.concat([header, body]);
  const cs = calcChecksum(frame);
  const payload = Buffer.concat([escape808(frame), Buffer.from([cs])]);
  return Buffer.concat([Buffer.from([0x7e]), payload, Buffer.from([0x7e])]);
}

function parseLocation(body) {
  if (body.length < 28) return null;
  const alarm  = body.readUInt32BE(0);
  const status = body.readUInt32BE(4);
  const lat    = body.readUInt32BE(8) / 1e6;
  const lng    = body.readUInt32BE(12) / 1e6;
  const alt    = body.readUInt16BE(16);
  const speed  = body.readUInt16BE(18) / 10;
  const dir    = body.readUInt16BE(20);
  const time   = bcdToDate(body.slice(22, 28));

  // Lat/Lng corrections based on status bits
  const isSouth = (status >> 2) & 1;
  const isWest  = (status >> 3) & 1;
  const hasGPS  = (status >> 1) & 1;

  return {
    latitude:  isSouth ? -lat : lat,
    longitude: isWest  ? -lng : lng,
    altitude: alt,
    speed_kmh: speed,
    direction: dir,
    timestamp: time,
    has_gps: !!hasGPS,
    alarm_flags: alarm,
    status_flags: status,
  };
}

function forwardToBase44(data) {
  if (!BASE44_WEBHOOK) return;
  try {
    const url = new URL(BASE44_WEBHOOK);
    const body = JSON.stringify(data);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'x-webhook-secret': WEBHOOK_SECRET,
      },
    }, (res) => {
      console.log('[JT808] Forwarded to Base44:', data.type, data.device_id, '- Status:', res.statusCode);
    });
    req.on('error', (err) => console.error('[JT808] Forward error:', err.message));
    req.write(body);
    req.end();
  } catch (err) {
    console.error('[JT808] Forward error:', err.message);
  }
}

// ── TCP Server ───────────────────────────────────────────────
const server = net.createServer((socket) => {
  let buf = Buffer.alloc(0);
  let devicePhone = null;
  console.log('[JT808] New connection from', socket.remoteAddress);

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);

    // Extract complete frames (between 0x7E markers)
    while (true) {
      const start = buf.indexOf(0x7e);
      if (start === -1) break;
      const end = buf.indexOf(0x7e, start + 1);
      if (end === -1) break;

      const rawFrame = buf.slice(start + 1, end);
      buf = buf.slice(end + 1);

      if (rawFrame.length < 13) continue;
      const unescaped = unescape808(rawFrame);
      const cs = unescaped[unescaped.length - 1];
      const payload = unescaped.slice(0, -1);
      const expected = calcChecksum(payload);
      if (cs !== expected) {
        console.warn('[JT808] Checksum mismatch');
        continue;
      }

      const { msgId, phone, serial, body } = parseFrame(payload);
      if (!devicePhone && phone) { devicePhone = phone; sessions[phone] = socket; }

      console.log(`[JT808] MsgID=0x${msgId.toString(16).padStart(4,'0')} Phone=${phone} Serial=${serial}`);

      if (msgId === 0x0100) {
        // Terminal Register
        console.log('[JT808] Device registered:', phone);
        socket.write(buildRegisterReply(serial, phone));
        forwardToBase44({ type: 'register', device_id: phone });

      } else if (msgId === 0x0102) {
        // Terminal Auth
        socket.write(buildReply(msgId, phone, serial, 0));
        forwardToBase44({ type: 'auth', device_id: phone });

      } else if (msgId === 0x0002) {
        // Heartbeat
        socket.write(buildReply(msgId, phone, serial, 0));
        forwardToBase44({ type: 'heartbeat', device_id: phone });

      } else if (msgId === 0x0200) {
        // Location Report
        const loc = parseLocation(body);
        if (loc) {
          socket.write(buildReply(msgId, phone, serial, 0));
          forwardToBase44({ type: 'location', device_id: phone, ...loc });
        }

      } else if (msgId === 0x0210) {
        // Sleep battery update
        const batt = body.readUInt8(0);
        socket.write(buildReply(msgId, phone, serial, 0));
        forwardToBase44({ type: 'battery', device_id: phone, battery_percent: batt });

      } else if (msgId === 0x0003) {
        // Logout
        socket.write(buildReply(msgId, phone, serial, 0));
        if (devicePhone) delete sessions[devicePhone];

      } else {
        // Generic reply for all other messages
        socket.write(buildReply(msgId, phone, serial, 0));
      }
    }
  });

  socket.on('close', () => {
    console.log('[JT808] Connection closed:', devicePhone);
    if (devicePhone) delete sessions[devicePhone];
  });

  socket.on('error', (err) => console.error('[JT808] Socket error:', err.message));
});

server.listen(TCP_PORT, '0.0.0.0', () => {
  console.log(`[JT808] TCP Server listening on port ${TCP_PORT}`);
  console.log('[JT808] Base44 Webhook:', BASE44_WEBHOOK || 'NOT SET');
});
📄 Dockerfile
