// Isolated production build check, called by verify-workflow-files.mjs --office-resume.
import { createServer } from 'node:http';
import { expect } from '@playwright/test';
import { readVaultCiphertext, readFixtureSnapshot } from './vault-qa.mjs';

export async function trialOfficeResume(page, password) {
  const requests = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (requests.length === 2) { res.writeHead(503).end(); return; }
    const message = requests.length === 4 ? { content: '已完成断点验收' } : {
      content: null, tool_calls: [{ id: 'document_' + requests.length, type: 'function', function: {
        name: 'create_document', arguments: JSON.stringify({ title: '综合检查', markdown: '# 初稿\n\n已持久化的合成内容。' }),
      } }],
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const field = name => page.getByLabel(name, { exact: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const click = name => button(name).click();
  const snapshot = async () => readFixtureSnapshot(page, password, await readVaultCiphertext(page));
  const title = '自主任务断点合成验收';
  try {
    await click('模型连接'); await field('连接名称').fill('本机验收');
    await field('调用方式').selectOption('local');
    await field('API Base URL').fill('http://127.0.0.1:' + server.address().port + '/v1');
    await field('模型名称').fill('synthetic-office'); await click('保存连接');
    await expect(page.getByText(/连接已加密保存/)).toBeVisible();
    await tab('任务'); await tab('长任务'); await tab('自主多步骤与历史');
    await field('任务标题').fill(title); await field('办公目标').fill('生成合成报告');
    await click('开始多步骤任务');
    await expect(button('从断点续跑')).toBeVisible();
    expect(requests).toHaveLength(2);
    await click('编辑与版本管理'); await click('编辑新版本');
    await field('编辑 Markdown').fill('# 只在本机编辑的版本'); await click('保存新版本');
    await expect(page.getByText('版本已保存到本机加密库。')).toBeVisible();
    const before = (await snapshot()).taskRuns.find(task => task.title === title);
    expect(before.status).toBe('failed'); expect(before.artifactIds).toHaveLength(2);
    await click('锁定本机密钥库'); await field('解锁口令').waitFor();
    await page.reload(); await field('解锁口令').fill(password); await click('解锁');
    await tab('任务'); await tab('长任务'); await tab('运行中心');
    await click('从断点续跑'); expect(requests).toHaveLength(2);
    await click('继续原任务');
    const row = page.getByRole('article').filter({ hasText: title });
    await expect(row.getByText('已完成', { exact: true })).toBeVisible();
    await click('锁定本机密钥库'); await field('解锁口令').waitFor();
    expect(requests).toHaveLength(4);
    expect(requests[2].messages.map(item => item.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(JSON.stringify(requests[2])).not.toContain('只在本机编辑');
    const after = await snapshot(), tasks = after.taskRuns.filter(item => item.title === title);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: before.id, artifactIds: before.artifactIds, status: 'succeeded', summary: '已完成断点验收' });
    expect(after.artifacts.find(file => file.id === before.artifactIds[1]).content).toContain('只在本机编辑');
    expect(after.toolRuns.find(step => step.officeReusedFrom && step.taskId === before.id)?.outputArtifactId).toBe(before.artifactIds[0]);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
