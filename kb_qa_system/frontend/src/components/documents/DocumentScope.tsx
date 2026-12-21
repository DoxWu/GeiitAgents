import { Building2, Globe, Lock } from 'lucide-react';
import type { DocumentResponse } from '@/types/document';

type Scope = Pick<DocumentResponse, 'visibility' | 'organization_id' | 'organization_name'>;

export function documentScope(doc: Scope) {
  if (doc.visibility === 'public') return '公共文档库';
  if (doc.visibility === 'organization') return '组织 · ' + (doc.organization_name || (doc.organization_id ? '#' + doc.organization_id : '未指定'));
  return '个人文档库';
}

export function DocumentScope({ doc }: { doc: Scope }) {
  const Icon = doc.visibility === 'public' ? Globe : doc.visibility === 'organization' ? Building2 : Lock;
  return <span title={documentScope(doc)} className="inline-flex min-w-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-ink-secondary">
    <Icon className="h-3 w-3 shrink-0" /><span className="truncate">{documentScope(doc)}</span>
  </span>;
}
