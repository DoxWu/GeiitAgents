export interface LibraryPage { q: string; scope: string; offset: number }
export const firstPage: LibraryPage = { q: '', scope: '', offset: 0 };
export const pageSize = 20;
export function pageQuery(page: LibraryPage) {
  const params = new URLSearchParams({ limit: String(pageSize + 1), offset: String(page.offset) });
  if (page.scope) params.set('organization_id', page.scope);
  if (page.q) params.set('q', page.q);
  return '?' + params.toString();
}
