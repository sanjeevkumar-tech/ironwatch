import { metricsAccess } from './metrics.controller';
import { safeEqual } from '../../common/utils/safe-equal';

describe('Metrics endpoint (IW-AUD-071)', () => {
  const token = 'a'.repeat(40);

  it('is off in production until METRICS_TOKEN is set', () => {
    expect(metricsAccess(undefined, { NODE_ENV: 'production' })).toBe('off');
    expect(metricsAccess('Bearer anything', { NODE_ENV: 'production', METRICS_TOKEN: '  ' })).toBe('off');
  });

  it('stays open on a developer machine without a token', () => {
    expect(metricsAccess(undefined, { NODE_ENV: 'development' })).toBe('ok');
  });

  it('answers only the scraper that sends the token', () => {
    const env = { NODE_ENV: 'production', METRICS_TOKEN: token };
    expect(metricsAccess(`Bearer ${token}`, env)).toBe('ok');
    expect(metricsAccess(undefined, env)).toBe('denied');
    expect(metricsAccess(`Bearer ${token}x`, env)).toBe('denied');
    expect(metricsAccess(token, env)).toBe('denied');
    // Also outside production, once a token is set
    expect(metricsAccess(undefined, { NODE_ENV: 'development', METRICS_TOKEN: token })).toBe('denied');
  });
});

describe('safeEqual (IW-AUD-074)', () => {
  it('compares secrets of any length without throwing', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('abc', '')).toBe(false);
    expect(safeEqual('abc', undefined)).toBe(false);
    expect(safeEqual('abc', 42)).toBe(false);
    expect(safeEqual('', '')).toBe(false);
  });
});
