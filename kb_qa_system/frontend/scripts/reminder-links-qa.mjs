// Run with verify-workflow-files.mjs --reminder-links [--native]. The real
// reminder routes run against an ephemeral SQLite database with no mail worker.
import { expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { readFixtureSnapshot, readVaultCiphertext } from './vault-qa.mjs';

export async function trialReminderLinks(page, password) {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const backend = 'http://127.0.0.1:' + port;
  const run = "import os, sys, runpy; sys.path.extend(filter(None, os.getenv('REMINDER_PYTHONPATH', '').split(os.pathsep))); runpy.run_path('tests/reminder_qa_server.py', run_name='__main__')";
  const service = spawn(process.env.REMINDER_QA_PYTHON || 'python', ['-c', run], {
    cwd: path.resolve('../backend'), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, REMINDER_QA_PORT: String(port), DEBUG: 'true', DATABASE_URL: 'postgresql+psycopg://fixture@127.0.0.1:1/fixture' },
  });
  let failure = '';
  service.on('error', error => { failure = error.message; });
  service.stderr.on('data', data => { failure = (failure + data).slice(-1000); });
  try {
    await expect.poll(async () => {
      if (service.exitCode !== null) throw new Error('Failed to start reminder fixture: ' + failure);
      try { return (await (await fetch(backend + '/healthz')).json()).fixture; } catch { return null; }
    }, { timeout: 25000 }).toBe('reminder-qa-memory-only');
    await exercise(page, password, backend);
  } finally {
    if (service.exitCode === null) service.kill();
  }
}

async function exercise(page, password, backend) {
  const account = { id: 1, username: 'qa-user', email: 'qa@example.test', is_active: true, is_superuser: false, user_type: 'regular', created_at: '2026-01-01T00:00:00Z' };
  const posts = [], changes = [], lookups = [];
  let offline = true, dropResponse = true;
  await page.route('**/api/v1/**', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname.endsWith('/auth/me')) return route.fulfill({ json: account });
    if (!url.pathname.startsWith('/api/v1/personal/')) return route.fulfill({ json: [] });
    if (offline) return route.abort();
    const create = req.method() === 'POST' && url.pathname.endsWith('/reminders');
    if (create) posts.push(req.postDataJSON());
    if (req.method() !== 'GET') changes.push(req.method());
    if (url.pathname.includes('/by-request/')) lookups.push(url.pathname.split('/').at(-1));
    const response = await route.fetch({ url: backend + url.pathname + url.search });
    if (create && dropResponse && response.status() === 201) { dropResponse = false; return route.abort(); }
    return route.fulfill({ response });
  });
  await page.evaluate(user => {
    localStorage.setItem('kb_account_server', 'https://account.example.test/api/v1');
    localStorage.setItem('kb_auth_server', 'https://account.example.test/api/v1');
    localStorage.setItem('kb_auth_tokens', JSON.stringify({ access_token: 'synthetic-fixture', refresh_token: 'synthetic-fixture', token_type: 'bearer' }));
    localStorage.setItem('kb_auth_user', JSON.stringify(user));
  }, account);
  const field = name => page.getByLabel(name, { exact: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const panel = page.getByRole('region', { name: '关联提醒' });
  async function reopen() {
    await click('锁定本机密钥库'); await field('解锁口令').waitFor();
    await page.reload(); await field('解锁口令').fill(password); await click('解锁');
    await click('笔记与待办');
  }
  await reopen();
  await field('标题').fill('本机待办原题'); await field('笔记或待办内容').fill('仅本机保存的样例内容');
  await field('截止时间').fill('2099-04-15T15:30'); await click('保存记录');
  await click('添加邮件提醒');
  await expect(field('提醒主题')).toHaveValue('待办提醒');
  await expect(field('提醒时间')).toHaveValue('2099-04-15T15:30');
  await field('提醒内容').fill('合成提醒内容'); await expect(button('保存提醒')).toBeDisabled();
  await reopen();
  await page.getByRole('button', { name: /^本机待办原题/ }).click();
  await expect(panel).toContainText('尚未提交');
  offline = false;
  await click('继续提醒草稿'); await expect(field('提醒内容')).toHaveValue('合成提醒内容');
  await click('保存提醒'); await expect(button('核查上次提交')).toBeEnabled();
  expect(posts).toHaveLength(1);
  expect(Object.keys(posts[0]).sort()).toEqual(['body', 'next_run_at', 'recurrence', 'request_id', 'subject', 'timezone']);
  expect(JSON.stringify(posts[0])).not.toContain('本机');
  await reopen();
  await page.getByRole('button', { name: /^本机待办原题/ }).click();
  await click('核查原提交'); await click('核查上次提交');
  await expect(button('打开本机待办：本机待办原题')).toBeEnabled();
  expect(posts).toHaveLength(1); expect(lookups).toEqual([posts[0].request_id]);
  await click('打开本机待办：本机待办原题');
  await expect(panel).toContainText('运行中'); await expect(panel).toContainText('上次同步');
  await field('状态').selectOption('done'); await click('保存记录');
  await expect(panel).toContainText('服务器仍有运行中的提醒');
  expect(changes).toEqual(['POST']);
  await click('查看与管理'); await click('暂停'); await expect(button('恢复')).toBeEnabled();
  await click('本机记录'); await expect(panel).toContainText('已暂停');
  await click('查看与管理'); await click('编辑 / 改期');
  await field('提醒时间').fill('2099-04-18T16:00'); await field('提醒主题').fill('改期后的提醒');
  await field('保存后恢复提醒').check(); await click('保存修改');
  await expect(button('暂停')).toBeEnabled(); await click('本机记录');
  await expect(panel).toContainText('改期后的提醒'); await expect(panel).toContainText('运行中');
  page.once('dialog', dialog => dialog.accept()); await click('解除关联');
  await expect(button('查看与管理')).toHaveCount(0);
  await click('笔记'); await field('标题').fill('本机样例笔记'); await click('保存记录');
  await click('关联已有提醒'); await click('关联本机记录'); await click('确认关联');
  await click('打开本机笔记：本机样例笔记'); await expect(panel).toContainText('改期后的提醒');
  expect(changes).toEqual(['POST', 'PATCH', 'PATCH']);
  await click('查看与管理'); await click('取消');
  page.once('dialog', dialog => dialog.accept()); await click('归档');
  await expect(button('恢复')).toBeEnabled(); await click('本机记录');
  await expect(panel).toContainText('已取消 · 已归档');
  await reopen(); await click('笔记'); await page.getByRole('button', { name: /^本机样例笔记/ }).click();
  await click('查看与管理'); await expect(button('恢复')).toBeEnabled();
  await click('本机记录');
  const before = changes.length;
  page.once('dialog', dialog => dialog.accept()); await click('删除记录');
  await expect(page.getByText('已删除。', { exact: true })).toBeVisible();
  const data = await readFixtureSnapshot(page, password, await readVaultCiphertext(page));
  expect(data.reminderLinks).toEqual([]); expect(data.reminderDrafts).toEqual([]);
  expect(data.personalItems).toHaveLength(1); expect(data.personalItems[0].status).toBe('done');
  expect(changes).toHaveLength(before); expect(posts).toHaveLength(1);
  const server = await (await fetch(backend + '/api/v1/personal/reminders/by-request/' + posts[0].request_id)).json();
  expect(server.status).toBe('cancelled'); expect(server.archived_at).toBeTruthy();
}
