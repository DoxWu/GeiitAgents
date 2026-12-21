import { validatePptxDesign, type PptxDesignDeck } from './pptxDesign';

export function pptxContentTargets(deck: PptxDesignDeck) {
  return deck.slides.flatMap(slide => slide.layout === 'custom'
    ? (slide.regions ?? []).filter(region => region.kind !== 'image' && region.description.trim()).map(region => ({
      key: `region:${slide.id}:${region.id}`, page: slide.title, topic: region.description, existing: region.text,
    }))
    : !slide.content.trim() || slide.topic.trim() ? [{ key: `slide:${slide.id}`, page: slide.title,
      topic: slide.topic || `根据演示主题补齐本页内容：${slide.title}`, existing: slide.content }] : []);
}

export function applyPptxContent(deck: PptxDesignDeck, content: string, selected?: { key: string; page: string }[]): PptxDesignDeck {
  const available = pptxContentTargets(deck);
  const targets = selected ?? available;
  if (!targets.length || targets.some(t => !available.some(x => x.key === t.key))) throw new Error('生成区域与当前设计不匹配。');
  const text = parsePptxContent(targets, content);
  return validatePptxDesign({ ...deck, slides: deck.slides.map(slide => ({ ...slide,
    content: text[`slide:${slide.id}`] ?? slide.content,
    regions: slide.regions?.map(region => ({ ...region, text: text[`region:${slide.id}:${region.id}`] ?? region.text })),
  })) });
}

export function reviewPptxContent(targets: { key: string; page: string }[], content: string) {
  let values: unknown;
  try { values = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
  catch { throw new Error('逐页写文需要 JSON 对象，模型返回了其他格式；原设计已保留。'); }
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('模型输出与页面区域不匹配。');
  const text = values as Record<string, string>;
  const invalid = targets.filter(({key}) => !Object.prototype.hasOwnProperty.call(text, key) || typeof text[key] !== 'string' || !text[key].trim() || text[key].includes('\0') || text[key].length > 12000);
  const changes = targets.filter(t => !invalid.includes(t)).map(t => ({ ...t, value: text[t.key] }));
  return { changes, invalid, extra: Object.keys(text).length > changes.length, text };
}

export function parsePptxContent(targets: { key: string; page: string }[], content: string) {
  const { invalid, extra, text } = reviewPptxContent(targets, content);
  if (invalid.length || extra) {
    const detail = invalid.map(t => t.page + ' · ' + t.key).slice(0, 5).join('、');
    throw new Error('模型输出与页面区域不匹配：' + (detail || '返回了多余区域') + '。原设计已保留。');
  }
  return text;
}
