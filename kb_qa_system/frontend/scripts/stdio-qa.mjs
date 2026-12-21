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

export async function trialStdio(page) {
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
    await click('锁定本机密钥库'); await page.getByLabel('解锁口令', {exact:true}).waitFor();
  } finally {
    page.off('dialog', acceptFixture);
    // Only remove the files and empty directories created above, never a package tree.
    for (const file of files.reverse()) await unlink(file);
    for (const dir of directories.reverse()) await rmdir(dir);
  }
}
