/**
 * Folder picker helpers. The PC is listed through the PowerShell provider's
 * structured `get_child_items` operation (allowed by the agent's default policy,
 * unlike raw PowerShell), which returns files and folders together.
 */
export interface Folder {
  name: string;
  path: string;
}

/** One level up on a Windows path; a drive root stays where it is. */
export function parentPath(path: string): string {
  const parts = path.replace(/\//g, '\\').split('\\').filter((part) => part.length > 0);
  if (parts.length <= 1) {
    return `${parts[0] ?? ''}\\`;
  }
  const parent = parts.slice(0, -1);
  return parent.length === 1 ? `${parent[0]}\\` : parent.join('\\');
}

/** Sub-folders from a `get_child_items` result, by name; anything malformed is skipped. */
export function childDirectories(result: unknown): Folder[] {
  const envelope = result as { result?: { items?: unknown } } | null;
  const items = envelope?.result?.items;
  if (!Array.isArray(items)) {
    return [];
  }
  const folders: Folder[] = [];
  for (const item of items as Record<string, unknown>[]) {
    if (
      typeof item?.['name'] === 'string' &&
      typeof item['full_name'] === 'string' &&
      typeof item['mode'] === 'string' &&
      item['mode'].startsWith('d')
    ) {
      folders.push({ name: item['name'], path: item['full_name'] });
    }
  }
  return folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}
