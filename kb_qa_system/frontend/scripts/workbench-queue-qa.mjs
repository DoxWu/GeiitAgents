import { expect } from '@playwright/test';
import { createServer } from 'node:http';
import path from 'node:path';

// Called only with the verifier's disposable workbench and synthetic profile.
export async function verifyQueue(page, output) {
  const pending = new Map(), sent = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const id = JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content;
    sent.push(id);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\n');
    pending.set(id, res);
    res.on('close', () => pending.delete(id));
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const field = name => page.getByLabel(name, { exact: true });
  const send = async id => {
    await button('新对话').first().click();
    await field('消息').fill(id);
    await button('发送').click();
    await expect(button('停止')).toBeVisible();
  };
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await button('模型连接').click();
    await button('编辑 合成备份连接').click();
    await field('API Base URL').fill('http://127.0.0.1:' + server.address().port + '/v1');
    await field('API Key').fill('fixture-only');
    await button('保存连接').click();
    await expect(page.getByText('连接已加密保存到本机。')).toBeVisible();
    for (const id of ['first', 'second', 'third']) {
      await send(id);
      await expect(page.getByText(/正在输出.*已收到 7 字符/)).toBeVisible();
    }
    await send('withdraw');
    await expect(page.getByText(/直连 · 本机排队/)).toBeVisible();
    await button('停止').click();
    await expect(button('停止')).toHaveCount(0);
    await send('fourth');
    await expect(page.getByText(/直连 · 本机排队/)).toBeVisible();
    expect(sent).toEqual(['first', 'second', 'third']);
    await page.screenshot({ path: path.join(output, 'queue.png') });
    pending.get('first').end('data: [DONE]\n\n');
    await expect(page.getByText(/正在输出.*已收到 7 字符/)).toBeVisible();
    await send('locked');
    await expect(page.getByText(/直连 · 本机排队/)).toBeVisible();
    await button('锁定本机密钥库').click();
    await expect(field('解锁口令')).toBeVisible();
    await expect.poll(() => pending.size).toBe(0);
    expect(sent).toEqual(['first', 'second', 'third', 'fourth']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
