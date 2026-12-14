import { vi } from 'vitest';

function isElementHidden(el: HTMLElement): boolean {
  let current: HTMLElement | null = el;
  while (current) {
    if (current.hasAttribute('hidden') || current.style.display === 'none') {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

/** jsdom has no layout; give visible elements a box so page-controller indexes them. */
export function installLayoutBoxMocks(): void {
  const getSize = (el: HTMLElement): { width: number; height: number } => {
    if (isElementHidden(el)) {
      return { width: 0, height: 0 };
    }
    if (el.tagName === 'BODY' || el.tagName === 'HTML') {
      return { width: 1024, height: 768 };
    }
    return { width: 160, height: 36 };
  };

  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return getSize(this).width;
  });

  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return getSize(this).height;
  });

  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const { width, height } = getSize(this);
    if (width === 0 || height === 0) {
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        right: 0,
        bottom: 0,
        toJSON: () => ({}),
      };
    }
    return {
      x: 16,
      y: 16,
      left: 16,
      top: 16,
      width,
      height,
      right: 16 + width,
      bottom: 16 + height,
      toJSON: () => ({}),
    };
  });
}
