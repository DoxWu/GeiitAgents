import type { OrganizationSummary } from '@/api/organizations';
import type { DocumentScope } from '@/types/document';

export function DocumentScopeSelect({ value, onChange, organizations, label, guest, pending }: {
  value: DocumentScope; onChange: (value: DocumentScope) => void;
  organizations: OrganizationSummary[]; label: string; guest?: boolean; pending?: boolean;
}) {
  const missing = value.startsWith('organization:') && !organizations.some(org => 'organization:' + org.id === value);
  return <label className="work-label min-w-0 flex-1 basis-36 text-xs">
    {label}
    <select className="work-input w-full min-w-0" aria-label={label} value={value}
      onChange={e => onChange(e.target.value as DocumentScope)}>
      <option value="accessible">全部可见资料</option>
      <option value="public">仅公共文档</option>
      {!guest && <>
        <option value="private">仅我的个人文档</option>
        <option value="mine">我上传的（含共享）</option>
        {organizations.map(item => <option key={item.id} value={'organization:' + item.id}>组织 · {item.name}</option>)}
        {missing && <option disabled value={value}>{pending ? '正在核对成员资格' : '原组织 · 请重新选择'}</option>}
      </>}
    </select>
  </label>;
}
