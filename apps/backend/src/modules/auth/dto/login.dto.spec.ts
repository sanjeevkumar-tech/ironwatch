import { ValidationPipe } from '@nestjs/common';
import { LoginDto } from './login.dto';

// The same options as the global pipe in main.ts
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const check = (body: object) => pipe.transform(body, { type: 'body', metatype: LoginDto });

describe('LoginDto', () => {
  it('accepts the 2-step code with the mfaToken older login pages send', async () => {
    await expect(check({ email: 'a@b.co', password: 'x', mfaCode: '123456', mfaToken: '' })).resolves.toMatchObject({ mfaCode: '123456' });
  });

  it('accepts the 2-step code on its own', async () => {
    await expect(check({ login: 'admin', password: 'x', mfaCode: 'ABCD1234' })).resolves.toMatchObject({ mfaCode: 'ABCD1234' });
  });

  it('still refuses unknown fields', async () => {
    await expect(check({ email: 'a@b.co', password: 'x', isSuperAdmin: true })).rejects.toThrow();
  });
});
