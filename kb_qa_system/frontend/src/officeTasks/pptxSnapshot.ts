import { validatePptxDesign, type PptxDesignSlide, type PptxDesignDeck } from './pptxDesign';
import type { WorkImage } from '@/types/workbench';

type SnapshotSlide = Omit<PptxDesignSlide, 'image' | 'extraImages'> & { imageIndex?: number; extraImageIndexes?: number[] };
export interface DeckSnapshot { title: string; theme: PptxDesignDeck['theme']; slides: SnapshotSlide[]; targets?: {key: string; page: string}[] }

export function splitDeck(deck: PptxDesignDeck) {
  const images: WorkImage[] = [];
  const slides: SnapshotSlide[] = deck.slides.map(({ image, extraImages, ...slide }) => {
    if (!image) return slide;
    const imageIndex = images.push(image) - 1;
    const extraImageIndexes = extraImages?.map(item => images.push(item) - 1);
    return { ...slide, imageIndex, extraImageIndexes };
  });
  return { slides, images };
}

export function restoreDeck(snapshot: DeckSnapshot, images: WorkImage[] = []) {
  const imageAt = (index: number) => {
    if (!Number.isInteger(index) || !images[index]) throw new Error('演示文稿引用的素材已缺失。');
    return images[index];
  };
  const slides = snapshot.slides.map(({ imageIndex, extraImageIndexes, ...slide }) => ({ ...slide,
    ...(imageIndex === undefined ? {} : { image: imageAt(imageIndex) }),
    ...(extraImageIndexes?.length ? { extraImages: extraImageIndexes.map(imageAt) } : {}),
  }));
  return validatePptxDesign({ title: snapshot.title, theme: snapshot.theme, slides });
}
