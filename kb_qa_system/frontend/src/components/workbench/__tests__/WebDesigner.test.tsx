import { expect, it } from 'vitest';
import { htmlFromArtifact } from '../webDesignerOutput';

it('embeds selected user images and applies an offline CSP to generated HTML', () => {
  const image = { name: 'hero.png', mimeType: 'image/png' as const, dataUrl: 'data:image/png;base64,iVBORw0KGgo=', bytes: 8 };
  const output = htmlFromArtifact('```html\n<!doctype html><html><head><title>Demo</title></head><body><img src="asset://image-1"></body></html>\n```', [image]);
  expect(output).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  expect(output).toContain("default-src 'none'");
  expect(output).toContain("connect-src 'none'");
  expect(output).toContain("script-src 'unsafe-inline'");
});

it('does not treat prose or an incomplete model response as a runnable page', () => {
  expect(htmlFromArtifact('Here is the HTML: <html><body>unsafe</body></html>', [])).toBeNull();
  expect(htmlFromArtifact('```html\n<body>unfinished', [])).toBeNull();
});

it('bounds repeated image expansion before building the preview string', () => {
  const image = { name: 'hero.png', mimeType: 'image/png' as const, dataUrl: 'data:image/png;base64,' + 'A'.repeat(1_000_000), bytes: 750000 };
  expect(htmlFromArtifact('```html\n' + '<img src="asset://image-1">'.repeat(9) + '\n```', [image])).toBeNull();
  expect(htmlFromArtifact('```html\n<img src="asset://image-1">\n```', [image])).toContain(image.dataUrl);
});

it('keeps a large original available for offline HTML delivery', () => {
  const image = {name:'hero.png', mimeType:'image/png' as const, dataUrl:'data:image/png;base64,' + 'A'.repeat(8500000), bytes:6375000};
  expect(htmlFromArtifact('```html\n<img src="asset://image-1">\n```', [image])?.length).toBeGreaterThan(image.dataUrl.length);
});
