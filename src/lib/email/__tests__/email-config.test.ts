import { afterEach, describe, expect, it } from 'bun:test';
import { isEmailConfigured } from '@/lib/email/config';
import { EmailService } from '@/lib/services/emailService';

const requiredSmtpVariables = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'EMAIL_FROM',
] as const;

const originalValues = new Map(
  requiredSmtpVariables.map((name) => [name, process.env[name]] as const)
);

function configureTestSmtp() {
  process.env.SMTP_HOST = 'smtp.example.test';
  process.env.SMTP_PORT = '465';
  process.env.SMTP_USER = 'test-user';
  process.env.SMTP_PASS = 'test-password';
  process.env.EMAIL_FROM = 'Portfolio Test <test@example.test>';
}

afterEach(() => {
  for (const name of requiredSmtpVariables) {
    const originalValue = originalValues.get(name);
    if (originalValue === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = originalValue;
    }
  }
});

describe('SMTP configuration requirements', () => {
  it('requires every configured SMTP field before a message can be sent', () => {
    configureTestSmtp();
    expect(isEmailConfigured()).toBe(true);

    for (const name of requiredSmtpVariables) {
      delete process.env[name];
      expect(isEmailConfigured()).toBe(false);
      configureTestSmtp();
    }
  });

  it('rejects a non-numeric SMTP port', () => {
    configureTestSmtp();
    process.env.SMTP_PORT = 'secure';

    expect(isEmailConfigured()).toBe(false);
  });

  it('fails an email send before connecting when required SMTP config is missing', async () => {
    configureTestSmtp();
    delete process.env.SMTP_PASS;

    await expect(
      new EmailService().sendContactConfirmation('recipient@example.test', {
        name: 'Test Recipient',
        subject: 'Test',
        messageId: 'contact-test',
        receivedAt: '2026-12-12',
      })
    ).rejects.toThrow('Failed to send confirmation email');
  });
});
