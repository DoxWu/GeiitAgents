// Opt-in, offline fixture for the Windows dev bundle. This exercises the
// packaged stdio bridge, not npm installation. Never use an existing package.
import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const server = `const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result;
  if (method === 'initialize') result = {protocolVersion: params.protocolVersion, capabilities:{tools:{}}};
  if (method === 'tools/list') result = {tools:[{
    name:'fixture_totals', description:'Test chart data', inputSchema:{type:'object',
    properties:{count:{type:'number'},enabled:{type:'boolean'}},required:['count','enabled']}
  }]};
  if (method === 'tools/call') {
    const {count, enabled} = params.arguments;
    result = params.name === 'fixture_totals' && count === 37 && enabled === true
      ? {structuredContent:{rows:[{label:'sample-one',total:count},{label:'sample-two',total:9}]}}
      : {isError:true};
  }
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});`;

export async function trialStdio(page, password) {
  if (process.platform !== 'win32') throw new Error('Windows dev build required');
  const base = path.resolve(process.env.LOCALAPPDATA, 'com.geiit.agents.dev', 'mcp-packages');
  await mkdir(base, { recursive: true });
  const root = await realpath(base);
  if (root.toLowerCase() !== base.toLowerCase() || (await readdir(root)).length) {
    throw new Error('Use an empty, non-linked dev MCP package directory for this optional test.');
  }
  const id = randomUUID(), name = 'geiit-qa-stdio', version = '1.0.0';
  const packageDir = path.join(root, id), modules = path.join(packageDir, 'node_modules'), entry = path.join(modules, name);
  const files = [], directories = [];
  const create = async (filename, content) => { await writeFile(filename, content, { flag: 'wx' }); files.push(filename); };
  const acceptFixture = dialog => dialog.message().includes(name) ? dialog.accept() : dialog.dismiss();
  try {
    for (const dir of [packageDir, modules, entry]) { await mkdir(dir); directories.push(dir); }
    await create(path.join(entry, 'fixture.cjs'), server);
    await create(path.join(entry, 'package.json'), JSON.stringify({name, version, bin: 'fixture.cjs'}));
    await create(path.join(packageDir, 'manifest.json'), JSON.stringify({id, name, version, ecosystem:'npm', entryPoints:[name]}));
    page.on('dialog', acceptFixture);
    const click = label => page.getByRole('button', {name:label, exact:true}).click();
    for (const tab of ['任务', '资源仓库']) await page.getByRole('tab', {name:tab, exact:true}).click();
    await click('新建MCP');
    await page.getByLabel('MCP transport').selectOption('stdio');
    await page.getByLabel('已安装 MCP 包').selectOption(id);
    await click('连接并发现工具');
    await page.getByRole('checkbox', {name:'fixture_totals'}).check();
    await click('加密保存选中工具');
    await page.getByText('试运行已保存的工具 · fixture_totals').click();
    const run = page.getByRole('button', { name:'运行一次', exact:true });
    const consent = page.getByRole('checkbox', { name:/允许本次将以上参数发送给/ });
    await page.getByLabel(/^count /).fill('37'); await consent.check();
    await page.getByLabel(/^enabled /).selectOption('true'); await expect(run).toBeDisabled();
    await consent.check(); await run.click();
    await expect(page.locator('details pre').filter({hasText:'sample-one'})).toBeVisible();
    await expect(consent).not.toBeChecked();
    await page.getByLabel('明细路径').fill('result.rows'); await click('将明细存为图表草稿');
    await expect(page.getByText(/已保存到图表工具的本机草稿/)).toBeVisible();
    if (password) {
      const field = label => page.getByLabel(label, { exact: true });
      await click('工作台备份');
      await field('备份口令').fill(password); await field('确认备份口令').fill(password);
      const [backup] = await Promise.all([page.waitForEvent('download'), click('下载加密工作台备份')]);
      await click('锁定工作台以准备恢复');
      await field('工作台备份文件').setInputFiles(await backup.path());
      for (const label of ['此备份的口令', '恢复后的新解锁口令', '确认新解锁口令']) await field(label).fill(password);
      await click('解密并预检查备份');
      await field('我已核对备份内容并确认整体恢复到本机工作台').check();
      await click('确认恢复工作台');
      await expect(page.getByText(/恢复已完成。请使用/)).toBeVisible();
      await click('返回工作台解锁');
      await field('解锁口令').fill(password); await click('解锁');
      await expect(page.getByText('本机密钥库已解锁', {exact:true})).toBeVisible();
      await click('工作台备份');
      await click('检查本机安装');
      await expect(page.getByRole('combobox', {name:/匹配的本机安装/})).toHaveValue(id);
      await field('启动参数（每行一项）').fill('fixture-rebound');
      await click('检查工具结构并加密绑定');
      await expect(page.getByText(/已核对并加密保存/)).toBeVisible();
      await expect(page.getByText(/个连接待绑定/)).toHaveCount(0);
      await page.getByRole('tab', { name: '对话', exact: true }).click();
    }
    await click('锁定本机密钥库'); await page.getByLabel('解锁口令', {exact:true}).waitFor();
  } finally {
    page.off('dialog', acceptFixture);
    // Only remove the files and empty directories created above, never a package tree.
    for (const file of files.reverse()) await unlink(file);
    for (const dir of directories.reverse()) await rmdir(dir);
  }
}
