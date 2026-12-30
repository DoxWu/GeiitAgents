// node scripts/verify-document-quality.mjs --workflow-sharing [--native]
import { randomUUID } from 'node:crypto';

export async function verifyWorkflowSharing({ backend, openAs, page, button, expect, native, checks, calls }) {
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(backend + '/api/v1/' + path, {
      method, headers: { 'x-qa-user': 'manager', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new Error(method + ' ' + path + ' failed: ' + response.status + ' ' + await response.text());
    if (response.status !== 204) return response.json();
  };
  const field = key => ({ key, type: 'string', required: true, label: key, description: '' });
  const tool = (name, version, result = 'result') => api('capabilities', 'POST', {
    organizationId: 1,
    resource: { id: randomUUID(), kind: 'tool', version, name, description: '', content: '',
      fn: { id: randomUUID(), version, name, code: 'return { ' + result + ': inputs.context.trim() };', reviewed: false,
        description: '', inputFields: [field('context')], outputFields: [field(result)] } },
  });
  const old = await tool('旧工具', 1);
  const next = await tool('精简文本', 2);
  await tool('不可互换的工具', 3, 'different');
  const sample = {
    id: randomUUID(), kind: 'agent', title: '合成归纳', x: 20, y: 20, text: '', includeInputs: true,
    categoryColumn: 0, valueColumns: [1], chartType: 'bar', unit: '',
    agent: { id: randomUUID(), name: '编辑', summary: '', instructions: '归纳输入内容',
      inputFields: [field('context')], outputFields: [field('result')],
      capabilities: [{ ...old.resource, sharedId: old.id }] },
    bindings: { context: { source: 'reference', value: '' } },
  };
  const definition = { format: 'geiit-workflow-definition', version: 3, exportedAt: new Date().toISOString(),
    workflow: { name: '旧版流程', nodes: [sample], edges: [] } };
  const route = 'organizations/1/workflows';
  const template = await api(route, 'POST', { name: '旧版流程', definition });
  await api('capabilities/' + old.id, 'DELETE');
  const fieldByName = name => page.getByLabel(name, { exact: true });
  const click = name => button(name).click();
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const changes = () => calls.filter(([, method, path]) => method !== 'GET' && path.includes('/workflows'));
  const lookups = [];
  page.on('request', request => {
    if (request.url().endsWith('/capabilities/resolve')) lookups.push(request.postDataJSON());
  });
  await openAs('member');
  const password = 'synthetic-test-vault';
  await fieldByName('解锁口令').fill(password);
  await fieldByName('确认口令').fill(password);
  await click('创建');
  await tab('任务');
  await tab('长任务');
  const name = fieldByName('工作流名称');
  await name.fill('要保留的修改');
  const select = fieldByName('组织工作流模板');
  await fieldByName('工作流共享组织').selectOption('1');
  await select.selectOption(template.id);
  await click('载入组织模板');
  const panel = page.getByRole('group', { name: '工作流兼容检查' });
  await expect(panel).toContainText('格式 v3 → v4');
  await expect(panel).toContainText('不可用');
  await click('取消检查');
  await expect(name).toHaveValue('要保留的修改');
  expect(changes()).toEqual([]);
  checks.push('summary, v3 check, revoked tool and cancel preserve current edits');
  await click('添加整理 Markdown');
  await click('保存工作流');
  await expect(page.getByText('工作流已加密保存 · 修订 1')).toBeVisible();
  await click('载入组织模板');
  await expect(panel).toContainText('不可用');
  await click('载入待修复草稿');
  await expect(name).toHaveValue('旧版流程');
  await expect(button('手动运行工作流')).toBeDisabled();
  await click('核对与替换依赖');
  await click('选择替代能力');
  await expect(panel).toContainText('输出字段不同');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1240, height: 840 });
  }
  await click('替换此处 · 精简文本 v2');
  await expect(panel).toContainText('依赖检查通过');
  await click('撤销本次全部替换');
  await expect(panel).toContainText('不可用');
  await click('选择替代能力');
  await click('替换此处 · 精简文本 v2');
  await click('应用替换到当前草稿');
  await expect(button('添加触发器')).toBeDisabled();
  await click('审阅 · 合成归纳');
  await page.locator('summary').filter({ hasText: '精简文本' }).click();
  const review = fieldByName('已审阅并允许此步骤调用 · 精简文本');
  await expect(review).not.toBeChecked();
  await review.check();
  await name.fill('修复副本');
  await click('保存工作流');
  await expect(button('添加触发器')).toBeEnabled();
  expect(lookups.length).toBeGreaterThan(2);
  expect(lookups.every(data => Object.keys(data).length === 1 && data.ids.length === 1 && [old.id, next.id].includes(data.ids[0]))).toBe(true);
  checks.push('incompatible output rejected, replace, undo, repair and review local copy; id-only checks');
  await select.selectOption('');
  await click('发布到组织');
  await expect(panel).toContainText('依赖检查通过');
  expect(changes()).toEqual([]);
  await click('确认发布到组织');
  await expect(page.getByText('工作流已发布到组织共享模板。')).toBeVisible();
  const published = await api(route + '/' + await select.inputValue());
  expect(published.definition.version).toBe(4);
  const node = published.definition.workflow.nodes[0];
  expect(node.id).not.toBe(sample.id);
  expect(node.agent.capabilities[0].sharedId).toBe(next.id);
  expect(node.agent.capabilities[0].fn.reviewed).toBe(false);
  expect(JSON.stringify(node)).not.toContain('profileId');
  expect((await api(route + '/' + template.id)).definition).toEqual(definition);
  await expect(review).toBeChecked();
  checks.push('explicit publication strips review, leaving the original template and current draft intact');
  await click('更新组织模板');
  await click('确认更新组织模板');
  await expect(page.getByText('组织工作流模板已更新。')).toBeVisible();
  expect(changes().map(([, method]) => method)).toEqual(['POST', 'PUT']);
  await click('载入组织模板');
  await click('载入为新草稿');
  await page.locator('summary').filter({ hasText: '精简文本' }).click();
  await expect(review).not.toBeChecked();
  checks.push('versioned update and reload require fresh device approval');
  const before = lookups.length;
  await fieldByName('选择工作流定义 JSON').setInputFiles({
    name: 'example.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(published.definition)),
  });
  await expect(panel).toContainText('尚未核对共享版本');
  expect(lookups).toHaveLength(before);
  await click('用当前账号核对依赖');
  await expect(panel).toContainText('依赖检查通过');
  expect(lookups).toHaveLength(before + 1);
  await click('取消检查');
  await expect(review).not.toBeChecked();
  checks.push('file checks need explicit account action and cancellation keeps the current copy');
}
