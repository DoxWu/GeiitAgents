import JSZip from 'jszip';
import { expect, it } from 'vitest';
import type { OfficeOriginal, TemplateFormat, WorkImage } from '@/types/workbench';
import { encodeBase64 } from '@/services/binaryBase64';
import { validateEditorProjects } from '@/services/editorProjects';
import { markdownToDocx } from './docx';
import { exportMarkdownPptx } from './pptx';
import { exportMarkdownTableXlsx } from './xlsx';
import { inspectTemplate, fillTemplate } from './officeTemplate';
import { fieldMessages, fieldSuggestions } from './templateFields';

const signal = new AbortController().signal;
async function original(zip: JSZip, format: TemplateFormat): Promise<OfficeOriginal> {
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  return { format, source: encodeBase64(bytes), name: '试填.' + format, bytes: bytes.byteLength };
}
const xml = (zip: JSZip, path: string) => zip.file(path)!.async('text');

it('fills split runs and repeated Word fields without reparsing user text or rebuilding styles', async () => {
  const zip = await JSZip.loadAsync((await markdownToDocx('# 标题\n\n原文', '项目')).bytes);
  const file = 'word/document.xml';
  zip.file(file, (await xml(zip, file)).replace('原文', '前{{项</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>目}}后{{编号}}'));
  zip.file('word/header1.xml', '<w:hdr xmlns:w="urn:word"><w:p><w:r><w:t>{{项目}}</w:t></w:r></w:p></w:hdr>');
  const src = await original(zip, 'docx');
  expect((await inspectTemplate(src)).fields.map(f => f.count)).toEqual([2, 1]);
  const out = await JSZip.loadAsync(await fillTemplate(src, new Map([['项目','<&{{编号}}\n后续'], ['编号','009']]), new Map(), signal));
  expect(await xml(out, file)).toContain('&lt;&amp;{{编号}}');
  expect(await xml(out, file)).toContain('后009');
  expect(await xml(out, 'word/header1.xml')).toContain('w:br');
  expect(await xml(out, 'word/styles.xml')).toEqual(await xml(zip, 'word/styles.xml'));
});

it('binds an image to one PPTX frame while retaining the other use of the original relationship', async () => {
  const zip = await JSZip.loadAsync((await exportMarkdownPptx('# 模板\n\n{{负责人}}', '项目')).bytes);
  const slide = 'ppt/slides/slide1.xml', rels = 'ppt/slides/_rels/slide1.xml.rels';
  const pic = (name: string) => '<p:pic><p:nvPicPr><p:cNvPr descr="' + name + '"/></p:nvPicPr><p:blipFill><a:blip r:embed="rOrig"/></p:blipFill></p:pic>';
  zip.file(slide, (await xml(zip, slide)).replace('</p:spTree>', pic('{{图片:封面}}') + pic('保留') + '</p:spTree>'));
  zip.file(rels, (await xml(zip, rels)).replace('</Relationships>', '<Relationship Id="rOrig" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/source.png"/></Relationships>'));
  zip.file('ppt/media/source.png', 'original');
  const src = await original(zip, 'pptx');
  const image: WorkImage = { mimeType: 'image/png', name: '替换.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=', bytes: 8 };
  const out = await JSZip.loadAsync(await fillTemplate(src, new Map([['负责人','甲\n乙']]), new Map([['封面',image]]), signal));
  expect((await xml(out, slide)).match(/r:embed="rOrig"/g)).toHaveLength(1);
  expect(await xml(out, slide)).toContain('a:br');
  expect(await xml(out, rels)).toContain('/ppt/media/fill-');
  expect(await xml(out,'ppt/media/source.png')).toBe('original');
  expect((await inspectTemplate(src)).fields.map(f => f.name)).toContain('封面');
});

it('distinguishes Excel shared text, literal formula-like input and true numeric cells', async () => {
  const zip = await JSZip.loadAsync(await exportMarkdownTableXlsx('| 项目 | 说明 |\n| --- | --- |\n| {{编号}} | {{备注}} |','演示'));
  const path = 'xl/worksheets/sheet1.xml';
  zip.file(path, (await xml(zip, path)).replace('</sheetData>', '<row r="3"><c r="A3" t="s" s="1"><v>0</v></c><c r="B3" t="s"><v>1</v></c><c r="C3"><f>A3*2</f><v>0</v></c></row></sheetData>'));
  zip.file('xl/sharedStrings.xml', '<sst xmlns="urn:test"><si><t>{{数字:金额}}</t></si><si><r><t>编号{{编</t></r><r><t>号}}</t></r></si></sst>');
  const src = await original(zip, 'xlsx'), plan = await inspectTemplate(src);
  expect(plan.formula).toBe(true);
  expect(plan.fields.find(f => f.name === '编号')?.count).toBe(2);
  const values = new Map([['编号','0012'],['备注','=2+2'],['金额','10.50']]);
  const out = await JSZip.loadAsync(await fillTemplate(src, values, new Map(), signal));
  const text = await xml(out,path);
  expect(text).toContain('0012'); expect(text).toContain('=2+2'); expect(text).not.toContain('<f>2+2');
  expect(text).toContain('<f>A3*2</f></c>'); expect(text).toMatch(/t="n" s="1"><v>10.5<\/v>/);
  expect(await xml(out,'xl/sharedStrings.xml')).toContain('编号0012');
  expect(await xml(out,'xl/workbook.xml')).toContain('fullCalcOnLoad="1"');
  await expect(fillTemplate(src, values.set('金额','=2+2'), new Map(), signal)).rejects.toThrow('有效数字');
});

it('validates the encrypted draft, rejects mixed types and retains only explicit model inputs', async () => {
  const zip = await JSZip.loadAsync((await markdownToDocx('本期：{{进展}}', '项目')).bytes);
  const template = await original(zip, 'docx');
  const draft = { values: [['进展','本机私密内容']], pictures: [], instructions: '整理' };
  const project = { kind: 'template', id: 'draft', title: '私密标题', updatedAt: new Date().toISOString(), images: [], template, content: JSON.stringify(draft) };
  validateEditorProjects([project]);
  expect(() => validateEditorProjects([{ ...project, template: { ...template, bytes: 2 } }])).toThrow();
  expect(() => validateEditorProjects([{ ...project, kind: 'chart' }])).toThrow();
  expect(() => validateEditorProjects([{ ...project, content: JSON.stringify({ ...draft, pictures: ['封面'] }) }])).toThrow();
  const fields = [{ name: '下一步', type: 'text' as const, places: ['机密'], count: 2 }];
  expect(JSON.parse(fieldMessages(fields, '整理')[1].content)).toEqual({ instructions: '整理', fields: [{ name: '下一步', type: 'text' }] });
  expect(() => fieldSuggestions(fields, '{"进展":"改写"}')).toThrow('请求之外');
  expect(fieldSuggestions(fields, '{"下一步":"复核"}').get('下一步')).toEqual('复核');
  zip.file('word/vbaProject.bin', 'macro');
  await expect(inspectTemplate(await original(zip, 'docx'))).rejects.toThrow('宏');
});
