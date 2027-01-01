import {
  DESKTOP_HEIGHT,
  DESKTOP_WIDTH,
  type PreviewPage,
} from '@n8n-werk/protocol/host-api/preview';

export const ZOOM_STEPS = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2] as const;
export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 2;
export const MIN_VIEWPORT_WIDTH = 320;
export const MIN_VIEWPORT_HEIGHT = 240;
export const DEFAULT_FILL_RATIO = 0.88;

export type PresetId = 'desktop' | 'tablet' | 'mobile';
export type ViewportOrientation = 'portrait' | 'landscape';

export type ViewportSizing =
  | {kind: 'auto'}
  | {kind: 'fill'}
  | {kind: 'preset'; id: PresetId; width: number; height: number}
  | {kind: 'custom'; width: number; height: number};

export const VIEWPORT_PRESET_SPECS: readonly {
  id: PresetId;
  label: string;
  width: number;
  height: number;
  rotatable: boolean;
}[] = [
  {
    id: 'desktop',
    label: 'Desktop',
    width: DESKTOP_WIDTH,
    height: DESKTOP_HEIGHT,
    rotatable: false,
  },
  {
    id: 'tablet',
    label: 'Tablet',
    width: 768,
    height: 1024,
    rotatable: true,
  },
  {
    id: 'mobile',
    label: 'Mobile',
    width: 390,
    height: 844,
    rotatable: true,
  },
];

function isPositiveNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

export function isViewportSizing(v: unknown): v is ViewportSizing {
  if (typeof v !== 'object' || v === null) return false;
  const x = v as Record<string, unknown>;
  if (x.kind === 'auto' || x.kind === 'fill') return true;

  if (x.kind === 'preset') {
    return (
      (x.id === 'desktop' || x.id === 'tablet' || x.id === 'mobile') &&
      isPositiveNumber(x.width) &&
      isPositiveNumber(x.height)
    );
  }

  if (x.kind === 'custom') {
    return isPositiveNumber(x.width) && isPositiveNumber(x.height);
  }

  return false;
}

export function isRotatableViewport(
  viewport: ViewportSizing,
): viewport is Extract<ViewportSizing, {kind: 'preset'}> {
  return (
    viewport.kind === 'preset' &&
    (viewport.id === 'tablet' || viewport.id === 'mobile')
  );
}

export function viewportOrientation(
  viewport: ViewportSizing,
): ViewportOrientation {
  return viewport.kind === 'preset' && viewport.width > viewport.height
    ? 'landscape'
    : 'portrait';
}

export function rotateViewport(viewport: ViewportSizing): ViewportSizing {
  if (!isRotatableViewport(viewport)) return viewport;

  return {
    ...viewport,
    width: viewport.height,
    height: viewport.width,
  };
}

export function setViewportOrientation(
  viewport: ViewportSizing,
  orientation: ViewportOrientation,
): ViewportSizing {
  if (!isRotatableViewport(viewport)) return viewport;
  const shortSide = Math.min(viewport.width, viewport.height);
  const longSide = Math.max(viewport.width, viewport.height);
  const width = orientation === 'landscape' ? longSide : shortSide;
  const height = orientation === 'landscape' ? shortSide : longSide;

  if (viewport.width === width && viewport.height === height) return viewport;

  return {
    ...viewport,
    width,
    height,
  };
}

export function nextZoom(current: number, dir: 1 | -1): number {
  const eps = 0.005;

  if (dir > 0) return ZOOM_STEPS.find(z => z > current + eps) ?? MAX_ZOOM;

  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    const z = ZOOM_STEPS[i];
    if (z !== undefined && z < current - eps) return z;
  }

  return MIN_ZOOM;
}

export function resolveViewport(
  viewport: ViewportSizing,
  page: Pick<PreviewPage, 'width'>,
  box: {w: number; h: number},
): {width: number; height: number; fills: boolean} {
  if (viewport.kind === 'fill') {
    return {
      width: Math.max(MIN_VIEWPORT_WIDTH, box.w),
      height: Math.max(MIN_VIEWPORT_HEIGHT, box.h),
      fills: true,
    };
  }

  if (viewport.kind === 'preset' || viewport.kind === 'custom') {
    return {width: viewport.width, height: viewport.height, fills: false};
  }

  // Pages with an explicit width (e.g. a sidebar prototype) keep that width; others open slightly inset so there's
  // breathing room around the frame and space to drag larger or smaller.
  if (page.width) {
    return {
      width: page.width,
      height: Math.max(
        MIN_VIEWPORT_HEIGHT,
        Math.round(box.h * DEFAULT_FILL_RATIO),
      ),
      fills: false,
    };
  }

  return {
    width: Math.max(MIN_VIEWPORT_WIDTH, Math.round(box.w * DEFAULT_FILL_RATIO)),
    height: Math.max(
      MIN_VIEWPORT_HEIGHT,
      Math.round(box.h * DEFAULT_FILL_RATIO),
    ),
    fills: false,
  };
}

export function clampViewport(
  w: number,
  h: number,
  maxW: number,
  maxH: number,
): {width: number; height: number} {
  return {
    width: Math.round(Math.max(MIN_VIEWPORT_WIDTH, Math.min(maxW, w))),
    height: Math.round(Math.max(MIN_VIEWPORT_HEIGHT, Math.min(maxH, h))),
  };
}

export function viewportLabel(
  viewport: ViewportSizing,
  page: Pick<PreviewPage, 'width'>,
): string {
  if (viewport.kind === 'fill') return 'Fill';

  if (viewport.kind === 'preset') {
    return (
      VIEWPORT_PRESET_SPECS.find(p => p.id === viewport.id)?.label ?? 'Custom'
    );
  }

  if (viewport.kind === 'custom') return `${viewport.width}×${viewport.height}`;

  return page.width ? `${page.width}px` : 'Fit';
}
