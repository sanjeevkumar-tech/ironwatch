import { sortOf } from './pagination.dto';

describe('sortOf (IW-AUD-051)', () => {
  const allowed = ['createdAt', 'email', 'username'] as const;

  it('sorts by an allowed column in the asked direction', () => {
    expect(sortOf({ sortBy: 'email', sortOrder: 'asc' }, allowed)).toEqual({ email: 'asc' });
  });

  it('never sorts by a column that is not on the list', () => {
    expect(sortOf({ sortBy: 'passwordHash', sortOrder: 'asc' }, allowed)).toEqual({ createdAt: 'asc' });
    expect(sortOf({ sortBy: 'mfaSecret' }, allowed)).toEqual({ createdAt: 'desc' });
  });

  it('treats anything but asc as desc', () => {
    expect(sortOf({ sortBy: 'email', sortOrder: 'DROP' as never }, allowed)).toEqual({ email: 'desc' });
  });
});
