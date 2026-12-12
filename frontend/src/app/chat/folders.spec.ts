import { childDirectories, parentPath } from './folders';

describe('parentPath', () => {
  it('goes one level up', () => {
    expect(parentPath('C:\\Projects\\demo')).toBe('C:\\Projects');
    expect(parentPath('C:\\Projects\\demo\\')).toBe('C:\\Projects');
  });

  it('stops at the drive root', () => {
    expect(parentPath('C:\\Projects')).toBe('C:\\');
    expect(parentPath('C:\\')).toBe('C:\\');
    expect(parentPath('C:')).toBe('C:\\');
  });

  it('accepts forward slashes', () => {
    expect(parentPath('D:/Projects/x')).toBe('D:\\Projects');
  });
});

describe('childDirectories', () => {
  it('keeps only folders, sorted by name, from an agent listing', () => {
    const result = {
      provider: 'windows_powershell',
      result: {
        items: [
          { name: 'zeta', full_name: 'C:\\P\\zeta', mode: 'd-----', length: null },
          { name: 'readme.md', full_name: 'C:\\P\\readme.md', mode: '-a----', length: 12 },
          { name: 'Alpha', full_name: 'C:\\P\\Alpha', mode: 'd-r---', length: null },
        ],
      },
    };
    expect(childDirectories(result)).toEqual([
      { name: 'Alpha', path: 'C:\\P\\Alpha' },
      { name: 'zeta', path: 'C:\\P\\zeta' },
    ]);
  });

  it('returns nothing for an unexpected shape', () => {
    expect(childDirectories(null)).toEqual([]);
    expect(childDirectories({ result: { items: 'x' } })).toEqual([]);
    expect(childDirectories({ result: { items: [{ name: 1, mode: 'd' }] } })).toEqual([]);
  });
});
