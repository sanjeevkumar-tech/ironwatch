import axios from 'axios';
import { NotificationsService } from './notifications.service';

const KEY = 'a'.repeat(64);

function makeService(env: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = { 'app.encryptionKey': KEY, 'smtp.host': 'smtp.gmail.com', ...env };
  const config = { get: (k: string) => values[k] };
  return new NotificationsService({} as never, config as never);
}

const alert = {
  title: 'CPU temp high',
  message: 'Inlet 48 °C > 45',
  severity: 'CRITICAL' as const,
  assetHostname: 'gpu-node-07',
  ruleName: 'Hot <inlet>',
  timestamp: new Date('2026-09-25T10:00:00Z'),
};

describe('NotificationsService', () => {
  let post: jest.SpiedFunction<typeof axios.post>;

  beforeEach(() => {
    post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { ok: true } });
  });
  afterEach(() => jest.restoreAllMocks());

  it('treats template placeholders as "email not set up" with a clear message', async () => {
    const svc = makeService({ 'smtp.user': 'your-email@gmail.com', 'smtp.password': 'CHANGE_ME' });
    expect(svc.emailConfigured).toBe(false);
    await expect(svc.sendAlert({ type: 'EMAIL', config: { to: 'ops@example.com' } }, alert)).rejects.toThrow(/SMTP_USER and SMTP_PASSWORD/);
  });

  it('encrypts secrets at rest and decrypts them only to send', async () => {
    const svc = makeService();
    const sealed = svc.sealConfig({ botToken: '123:ABC', chatId: '-1001' });
    expect(sealed.botToken).toMatch(/^enc:/);
    expect(sealed.chatId).toBe('-1001');
    expect(svc.sealConfig(sealed).botToken).toBe(sealed.botToken); // not double-encrypted

    await svc.sendAlert({ type: 'TELEGRAM', config: sealed }, alert);
    const [url, body] = post.mock.calls[0];
    expect(url).toBe('https://api.telegram.org/bot123:ABC/sendMessage');
    expect(body).toMatchObject({ chat_id: '-1001', parse_mode: 'HTML' });
    expect((body as { text: string }).text).toContain('Hot &lt;inlet&gt;'); // HTML-escaped
  });

  it('sends to every Telegram chat and explains a missing chat', async () => {
    const svc = makeService();
    await svc.sendAlert({ type: 'TELEGRAM', config: { botToken: 't', chatId: '111, 222' } }, alert);
    expect(post).toHaveBeenCalledTimes(2);

    post.mockRejectedValueOnce(Object.assign(new axios.AxiosError('400'), { response: { data: { description: 'Bad Request: chat not found' } } }));
    await expect(svc.sendAlert({ type: 'TELEGRAM', config: { botToken: 't', chatId: '333' } }, alert)).rejects.toThrow(/press Start/);
  });

  it('sends a WhatsApp template through Meta with a single-line variable', async () => {
    const svc = makeService();
    await svc.sendAlert(
      { type: 'WHATSAPP', config: { provider: 'meta', phoneNumberId: '555', accessToken: 'EAAG', to: '+91 98765 43210', templateName: 'server_alert', templateLanguage: 'en' } },
      alert,
    );
    const [url, body, opts] = post.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v23.0/555/messages');
    expect(opts?.headers).toMatchObject({ Authorization: 'Bearer EAAG' });
    const b = body as { to: string; template: { name: string; components: Array<{ parameters: Array<{ text: string }> }> } };
    expect(b.to).toBe('919876543210');
    expect(b.template.name).toBe('server_alert');
    expect(b.template.components[0].parameters[0].text).not.toMatch(/\n/);
  });

  it('sends WhatsApp through Twilio as a form post', async () => {
    const svc = makeService();
    await svc.sendAlert({ type: 'WHATSAPP', config: { provider: 'twilio', accountSid: 'AC1', authToken: 'tok', from: '+14155238886', to: '919876543210' } }, alert);
    const [url, body, opts] = post.mock.calls[0];
    expect(url).toContain('/Accounts/AC1/Messages.json');
    const form = new URLSearchParams(body as string);
    expect(form.get('From')).toBe('whatsapp:+14155238886');
    expect(form.get('To')).toBe('whatsapp:+919876543210');
    expect(opts?.auth).toEqual({ username: 'AC1', password: 'tok' });
  });

  it('refuses channel types that cannot deliver', async () => {
    await expect(makeService().sendAlert({ type: 'PAGERDUTY', config: {} }, alert)).rejects.toThrow(/not supported/);
  });
});

describe('NotificationsService: webhook and Slack URLs stay on the public Internet (IW-AUD-022)', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it('refuses http://127.0.0.1 and internal names before anything is sent', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.OUTBOUND_ALLOW_PRIVATE;
    const post = jest.fn();
    const config = { get: (_k: string, d?: unknown) => d };
    const svc = new NotificationsService({ post } as never, config as never);
    await expect(svc.sendWebhook('http://127.0.0.1:3001/api/v1/system', { event: 'test' })).rejects.toThrow(/private or internal address/);
    await expect(svc.sendSlack('http://redis:6379/', { text: 'x' })).rejects.toThrow(/private or internal address|does not resolve/);
    await expect(svc.sendWebhook('file:///etc/passwd', { event: 'test' })).rejects.toThrow(/https:\/\/ or http:\/\//);
    expect(post).not.toHaveBeenCalled();
  });
});
