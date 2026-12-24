import net from 'node:net';
import tls from 'node:tls';

export interface SmtpMessage {
  host: string;
  connectHost?: string;
  port: number;
  secure: boolean;
  from: string;
  to: string[];
  subject: string;
  body: string;
  authSecret?: string;
  signal: AbortSignal;
}

export interface SmtpDeliveryResult {
  ok: boolean;
  code: number;
  retryable: boolean;
  error?: string;
}

const emailPattern = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function parseSmtpChannelUrl(raw: string): {
  protocol: 'smtp:' | 'smtps:';
  host: string;
  port: number;
  from: string;
  to: string[];
} {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid email channel URL');
  }
  if (parsed.protocol !== 'smtp:' && parsed.protocol !== 'smtps:')
    throw new Error('Invalid email channel protocol');
  if (parsed.username || parsed.password || parsed.hash || !parsed.hostname)
    throw new Error('Invalid email channel URL');
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'smtps:' ? 465 : 25;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid email channel port');
  const from = (parsed.searchParams.get('from') ?? '').trim();
  const toRaw = (parsed.searchParams.get('to') ?? '').trim();
  const to = toRaw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (
    !emailPattern.test(from) ||
    !to.length ||
    to.length > 20 ||
    !to.every((v) => emailPattern.test(v))
  )
    throw new Error('Invalid email channel addresses');
  return {
    protocol: parsed.protocol,
    host: parsed.hostname.replace(/^\[|\]$|\.+$/g, ''),
    port,
    from,
    to,
  };
}

function dotStuff(text: string): string {
  return text
    .replace(/\r?\n/g, '\r\n')
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? '.' + line : line))
    .join('\r\n');
}

function sanitizeHeader(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

export async function sendSmtpAlert(message: SmtpMessage): Promise<SmtpDeliveryResult> {
  const socket: net.Socket = message.secure
    ? tls.connect({
        host: message.connectHost ?? message.host,
        port: message.port,
        servername: message.host,
        rejectUnauthorized: true,
      })
    : net.connect({
        host: message.connectHost ?? message.host,
        port: message.port,
      });

  let buffer = '';
  let closed = false;
  let pendingResolve: ((reply: { code: number; text: string }) => void) | undefined;
  let pendingReject: ((error: Error) => void) | undefined;

  const fail = (err: Error) => {
    if (closed) return;
    closed = true;
    socket.destroy();
    const rej = pendingReject;
    pendingResolve = undefined;
    pendingReject = undefined;
    rej?.(err);
  };

  const onAbort = () => fail(new Error('smtp_aborted'));
  if (message.signal.aborted) {
    socket.destroy();
    return { ok: false, code: 0, retryable: true, error: 'smtp_aborted' };
  }
  message.signal.addEventListener('abort', onAbort, { once: true });

  const tryFlushReply = () => {
    if (!pendingResolve) return;
    const lines = buffer.split('\r\n');
    let consumed = 0;
    const collected: string[] = [];
    for (let i = 0; i < lines.length - 1; i += 1) {
      const line = lines[i]!;
      consumed += line.length + 2;
      collected.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        buffer = buffer.slice(consumed);
        const code = Number(line.slice(0, 3));
        const res = pendingResolve;
        pendingResolve = undefined;
        pendingReject = undefined;
        res({ code, text: collected.join('\n') });
        return;
      }
    }
  };

  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    tryFlushReply();
  });
  socket.on('error', (err) => fail(err));
  socket.on('close', () => fail(new Error('smtp_closed')));

  const readReply = () =>
    new Promise<{ code: number; text: string }>((resolve, reject) => {
      if (closed) {
        reject(new Error('smtp_closed'));
        return;
      }
      pendingResolve = resolve;
      pendingReject = reject;
      tryFlushReply();
    });

  const command = async (line: string) => {
    socket.write(line + '\r\n');
    return readReply();
  };

  const evaluate = (reply: { code: number; text: string }, expectedPrefix: number) => {
    if (Math.floor(reply.code / 100) === expectedPrefix) return null;
    return {
      ok: false,
      code: reply.code,
      retryable: reply.code >= 400 && reply.code < 500,
      error: `SMTP ${reply.code}`,
    };
  };

  try {
    const greeting = await readReply();
    const gErr = evaluate(greeting, 2);
    if (gErr) return gErr;

    const ehlo = await command('EHLO telemetry.local');
    const eErr = evaluate(ehlo, 2);
    if (eErr) return eErr;

    if (message.authSecret) {
      const sep = message.authSecret.indexOf(':');
      if (sep > 0) {
        const user = message.authSecret.slice(0, sep);
        const pass = message.authSecret.slice(sep + 1);
        const token = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
        const authReply = await command(`AUTH PLAIN ${token}`);
        const aErr = evaluate(authReply, 2);
        if (aErr) return aErr;
      }
    }

    const mailFrom = await command(`MAIL FROM:<${message.from}>`);
    const mErr = evaluate(mailFrom, 2);
    if (mErr) return mErr;

    for (const rcpt of message.to) {
      const rcptReply = await command(`RCPT TO:<${rcpt}>`);
      const rErr = evaluate(rcptReply, 2);
      if (rErr) return rErr;
    }

    const dataStart = await command('DATA');
    const dErr = evaluate(dataStart, 3);
    if (dErr) return dErr;

    const payload = [
      `From: <${message.from}>`,
      `To: ${message.to.map((v) => `<${v}>`).join(', ')}`,
      `Subject: ${sanitizeHeader(message.subject)}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      dotStuff(message.body),
      '.',
    ].join('\r\n');
    const dataEnd = await command(payload);
    const endErr = evaluate(dataEnd, 2);
    if (endErr) return endErr;

    try {
      await command('QUIT');
    } catch {}
    return { ok: true, code: dataEnd.code, retryable: false };
  } catch (err) {
    return {
      ok: false,
      code: 0,
      retryable: true,
      error: err instanceof Error ? err.message : 'smtp_error',
    };
  } finally {
    message.signal.removeEventListener('abort', onAbort);
    closed = true;
    socket.end();
    socket.destroy();
  }
}
