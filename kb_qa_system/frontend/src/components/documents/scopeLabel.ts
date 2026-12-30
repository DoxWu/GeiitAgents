import type { DocumentResponse } from '@/types/document';

export type Scope = Pick<DocumentResponse, 'visibility' | 'organization_id' | 'organization_name'>;

export function documentScope(doc: Scope) {
  if (doc.visibility === 'public') return '公共文档库';
  if (doc.visibility === 'organization') return '组织 · ' + (doc.organization_name || (doc.organization_id ? '#' + doc.organization_id : '未指定'));
  return '个人文档库';
}
