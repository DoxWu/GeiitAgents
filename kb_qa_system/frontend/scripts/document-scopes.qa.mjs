// node scripts/verify-document-quality.mjs --scopes [--native]
export async function verifyScopes({ backend, openAs, page, button, expect, native, checks, calls }) {
  const label = name => page.getByLabel(name, { exact: true });
  const click = name => button(name).click();
  const group = id => 'organization:' + id;
  const list = label('列表范围'), target = label('上传与导入目标');
  const titles = id => page.locator('span[title="组织 · ' + (id === 1 ? '示例组织' : '第二组织') + '"]');
  const read = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname === '/api/v1/documents') read.push(Object.fromEntries(url.searchParams));
  });
  await openAs('member');
  await list.selectOption(group(1));
  const search = page.locator('input[placeholder="搜索标题或文件名..."]:visible');
  await search.fill('年度资料');
  await search.press('Enter');
  await expect.poll(() => read.at(-1)?.search).toBe('年度资料');
  await expect(titles(1)).toHaveCount(20);
  await expect(titles(2)).toHaveCount(0);
  await expect(target).toHaveValue('private');
  await target.selectOption(group(1));
  await click('第 6 页');
  await expect(titles(1)).toHaveCount(1);
  expect(read.at(-1)).toMatchObject({ page: '6', scope: group(1), search: '年度资料' });
  await list.selectOption(group(2));
  await expect(titles(2)).toHaveCount(20);
  await expect(titles(1)).toHaveCount(0);
  await expect(target).toHaveValue(group(1));
  await expect(page.getByText(/不在当前列表范围/)).toBeVisible();
  await click('第 6 页');
  await expect(titles(2)).toHaveCount(1);
  await expect(page.getByText('report-101.txt', { exact: true }).first()).toBeVisible();
  expect(calls.filter(([, , path]) => path.endsWith('/organizations/mine')).length).toBeLessThan(5);
  checks.push('two group searches, document 101, independent upload destination and pagination');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect(list).toBeVisible();
    await page.setViewportSize({ width: 1240, height: 840 });
  }
  await openAs('member', '/chat');
  await label('问答范围').selectOption(group(2));
  await click('从文档库选择');
  const picker = label('选文范围');
  await expect(picker).toHaveValue(group(2));
  await expect(page.getByText('已显示 20 / 101 份可问答文档')).toBeVisible();
  for (const count of [40, 60, 80, 100, 101]) {
    await click('加载更多');
    await expect(page.getByText('已显示 ' + count + ' / 101 份可问答文档')).toBeVisible();
  }
  await expect(titles(2)).toHaveCount(101);
  await picker.selectOption(group(1));
  await label('搜索可问答文档').fill('report-101');
  await expect(titles(1)).toHaveCount(1);
  await expect(titles(2)).toHaveCount(0);
  await expect(label('问答范围')).toHaveValue(group(2));
  expect(read.filter(q => q.cursor).length).toBe(5);
  checks.push('picker inherits question scope, five cursor pages and independent file filtering');
  await openAs('member');
  await list.selectOption(group(2));
  await target.selectOption(group(1));
  await expect(titles(2)).toHaveCount(20);
  const res = await fetch(backend + '/api/v1/organizations/1/members/2', {
    method: 'PUT', headers: { 'x-qa-user': 'siteadmin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ active: false, role: 'member' }),
  });
  expect(res.ok).toBe(true);
  await click('刷新范围');
  await expect(list.locator('option[value="organization:1"]')).toHaveCount(0);
  await expect(button('上传文档')).toBeDisabled();
  await expect(button('URL 导入')).toBeDisabled();
  await target.selectOption(group(2));
  await expect(button('上传文档')).toBeEnabled();
  await expect(titles(2)).toHaveCount(20);
  checks.push('membership removal disables stale destination and preserves another organization');
  await button('预览').first().click();
  await expect(button('关闭预览')).toBeVisible();
  const adjust = async active => {
    const response = await fetch(backend + '/api/v1/organizations/2/members/2', {
      method: 'PUT', headers: { 'x-qa-user': 'siteadmin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ active, role: 'member' }),
    });
    expect(response.ok).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  };
  await adjust(false);
  await expect(page.getByText(/当前组织不可用/)).toBeVisible();
  await expect(button('关闭预览')).toHaveCount(0);
  await expect(titles(2)).toHaveCount(0);
  await expect(list).toHaveValue(group(2));
  await expect(button('上传文档')).toBeDisabled();
  await adjust(true);
  await expect(titles(2)).toHaveCount(20);
  await expect(button('关闭预览')).toHaveCount(0);
  checks.push('revocation closes open preview without widening scope, restored membership reloads the list');
  await openAs('member', '/organizations');
  const groupCard = page.locator('article').filter({ hasText: '示例组织' }).first();
  await groupCard.getByText('申请加入').click();
  await expect(groupCard).toContainText('加入待审批');
  await openAs('manager', '/organizations');
  await groupCard.getByText('示例组织').click();
  await click('批准');
  await expect(page.getByText('没有待处理申请。')).toBeVisible();
  await expect(page.getByText('user2@example.test', { exact: true })).toBeVisible();
  await openAs('member', '/organizations');
  await groupCard.getByText('申请退出').click();
  await expect(groupCard).toContainText('退出待审批');
  checks.push('join, organization approval, member list refresh and pending leave');
  await openAs('siteadmin', '/organizations');
  await groupCard.getByText('示例组织').click();
  const searchUsers = page.getByPlaceholder('搜索用户名或邮箱');
  await searchUsers.fill('user2');
  await click('搜索');
  await page.getByRole('button', { name: /user2@example.test/ }).click();
  await click('直接移出');
  await expect(page.getByText('成员已移出组织。')).toBeVisible();
  await expect(page.getByText('没有待处理申请。')).toBeVisible();
  await expect(page.getByText('user2@example.test', { exact: true })).toHaveCount(0);
  await click('停用组织');
  await expect(groupCard).toContainText('已停用');
  await page.locator('article').filter({ hasText: '第二组织' }).first().getByText('第二组织').click();
  await groupCard.getByText('示例组织').click();
  await click('启用组织');
  await expect(page.getByText('组织已启用。')).toBeVisible();
  await expect(button('停用组织')).toBeEnabled();
  expect(calls.some(([, method, path]) => method === 'PUT' && path.endsWith('/members/2'))).toBe(true);
  checks.push('administrator adjustment clears pending request, deactivate and re-enable');
  await openAs('siteadmin');
  await target.selectOption(group(1));
  await expect(list.locator('option[value="organization:1"]')).toHaveCount(0);
  const disable = await fetch(backend + '/api/v1/organizations/1', {
    method: 'PATCH', headers: { 'x-qa-user': 'siteadmin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ isActive: false }),
  });
  expect(disable.ok).toBe(true);
  await click('刷新范围');
  await expect(button('上传文档')).toBeDisabled();
  await expect(button('URL 导入')).toBeDisabled();
  await expect(target).toHaveValue(group(1));
  await target.selectOption('private');
  await expect(button('上传文档')).toBeEnabled();
  checks.push('administrator refresh removes inactive destinations without granting document read access');
}
