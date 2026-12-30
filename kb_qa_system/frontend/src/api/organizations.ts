import { pageQuery, type LibraryPage } from './library';
import { apiClient } from '@/api/client';
import { workflowHasLocalMcp } from '@/agents/capabilities';

export interface OrganizationSummary {
  id: number;
  name: string;
  slug: string;
  description: string;
  isActive: boolean;
  memberCount?: number;
  role?: 'member' | 'org_admin';
}

export interface OrganizationMembershipSummary {
  organization: OrganizationSummary;
  canLeave?: boolean;
  role: 'member' | 'org_admin';
  status: 'active' | 'pending';
  pendingAction: 'join' | 'leave' | null;
  requestedAt: string;
}

export interface OrganizationMember {
  userId: number;
  username: string;
  email: string;
  role: 'member' | 'org_admin';
  status: 'active' | 'pending';
  pendingAction: 'join' | 'leave' | null;
}

export interface OrganizationRequest {
  userId: number;
  username: string;
  email: string;
  action: 'join' | 'leave';
  requestedAt: string;
}

export interface OrganizationWorkflowSummary {
  id: string;
  organizationId: number;
  name: string;
  ownerId: number;
  updatedAt: string;
}

export interface OrganizationWorkflowTemplate extends OrganizationWorkflowSummary {
  definition: unknown;
}

const requestOptions = { cache: 'no-store' as RequestCache, redirect: 'error' as RequestRedirect };

export function listOrganizationCatalog(): Promise<OrganizationSummary[]> {
  return apiClient.get('/organizations/catalog', requestOptions);
}

export function listMyOrganizations(): Promise<OrganizationMembershipSummary[]> {
  return apiClient.get('/organizations/mine', requestOptions);
}

export function listAdminOrganizations(): Promise<OrganizationSummary[]> {
  return apiClient.get('/organizations/admin', requestOptions);
}

export function createOrganization(body: Pick<OrganizationSummary, 'name' | 'slug' | 'description'>): Promise<OrganizationSummary> {
  return apiClient.post('/organizations', body, requestOptions);
}

export function updateOrganization(id: number, body: Partial<Pick<OrganizationSummary, 'name' | 'description' | 'isActive'>>): Promise<OrganizationSummary> {
  return apiClient.request(`/organizations/${id}`, { ...requestOptions, method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
}

export function requestOrganizationJoin(id: number): Promise<unknown> {
  return apiClient.post(`/organizations/${id}/join`, {}, requestOptions);
}

export function requestOrganizationLeave(id: number): Promise<unknown> {
  return apiClient.post(`/organizations/${id}/leave`, {}, requestOptions);
}

export function listOrganizationMembers(id: number): Promise<OrganizationMember[]> {
  return apiClient.get(`/organizations/${id}/members`, requestOptions);
}

export function listOrganizationRequests(id: number): Promise<OrganizationRequest[]> {
  return apiClient.get(`/organizations/${id}/requests`, requestOptions);
}

export function decideOrganizationRequest(id: number, userId: number, decision: 'approve' | 'reject', request: OrganizationRequest): Promise<unknown> {
  return apiClient.post(`/organizations/${id}/requests/${userId}`, {
    decision, expectedAction: request.action, expectedRequestedAt: request.requestedAt,
  }, requestOptions);
}

export function searchOrganizationUsers(query: string): Promise<{ id: number; username: string; email: string }[]> {
  return apiClient.get(`/organizations/search-users?q=${encodeURIComponent(query)}`, requestOptions);
}

export function setOrganizationMembership(id: number, userId: number, active: boolean, role: 'member' | 'org_admin' = 'member'): Promise<unknown> {
  return apiClient.request(`/organizations/${id}/members/${userId}`, { ...requestOptions, method: 'PUT', body: JSON.stringify({ active, role }), headers: { 'Content-Type': 'application/json' } });
}

export function setOrganizationRole(id: number, userId: number, role: 'member' | 'org_admin'): Promise<unknown> {
  return apiClient.request(`/organizations/${id}/members/${userId}/role`, { ...requestOptions, method: 'PUT', body: JSON.stringify({ role }), headers: { 'Content-Type': 'application/json' } });
}

export function listOrganizationWorkflows(id: number, page?: LibraryPage): Promise<OrganizationWorkflowSummary[]> {
  return apiClient.get(`/organizations/${id}/workflows` + (page ? pageQuery(page) + '&' : '?') + 'summary=true', requestOptions);
}

export function getOrganizationWorkflow(id: number, workflowId: string): Promise<OrganizationWorkflowTemplate> {
  return apiClient.get(`/organizations/${id}/workflows/${encodeURIComponent(workflowId)}`, requestOptions);
}

function checkSharedWorkflow(definition: unknown) {
  if (workflowHasLocalMcp((definition as { workflow?: object })?.workflow ?? definition as object)) throw new Error('请移除工作流中的本机 MCP 节点或替换为已审批的共享能力。');
  const serialized = JSON.stringify(definition, (key, value) => {
    if (/^local(?:Env|Args|Package|ConnectionId|EntryPoint|InputMode|SchemaHash|RebindRequired)$/i.test(key) && value !== undefined || key === 'transport' && value === 'stdio') throw new Error('共享模板中不能包含本机 MCP 参数。');
    return value;
  });
  if (new TextEncoder().encode(serialized).length > 512 * 1024) throw new Error('组织模板超过 512 KiB，请缩短指令或拆分流程。');
}

export function publishOrganizationWorkflow(id: number, name: string, definition: unknown): Promise<OrganizationWorkflowTemplate> {
  checkSharedWorkflow(definition);
  return apiClient.post(`/organizations/${id}/workflows`, { name, definition }, requestOptions);
}

function templateUrl(item: OrganizationWorkflowSummary) {
  return `/organizations/${item.organizationId}/workflows/${encodeURIComponent(item.id)}?expected_updated_at=${encodeURIComponent(item.updatedAt)}`;
}

export function updateOrganizationWorkflow(item: OrganizationWorkflowSummary, name: string, definition: unknown): Promise<OrganizationWorkflowTemplate> {
  checkSharedWorkflow(definition);
  return apiClient.request(templateUrl(item), { ...requestOptions, method: 'PUT', body: JSON.stringify({ name, definition }), headers: { 'Content-Type': 'application/json' } });
}

export function deleteOrganizationWorkflow(item: OrganizationWorkflowSummary): Promise<void> {
  return apiClient.request(templateUrl(item), { ...requestOptions, method: 'DELETE' });
}
