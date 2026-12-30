import { Building2, Globe, Lock } from 'lucide-react';
import { documentScope, type Scope } from './scopeLabel';

export function DocumentScope({ doc }: { doc: Scope }) {
  const Icon = doc.visibility === 'public' ? Globe : doc.visibility === 'organization' ? Building2 : Lock;
  return <span title={documentScope(doc)} className="inline-flex min-w-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-ink-secondary">
    <Icon className="h-3 w-3 shrink-0" /><span className="truncate">{documentScope(doc)}</span>
  </span>;
}
