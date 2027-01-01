import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  isRotatableViewport,
  isViewportSizing,
  resolveViewport,
  rotateViewport,
  setViewportOrientation,
  viewportLabel,
  viewportOrientation,
  type ViewportSizing,
} from '../src/renderer/src/features/artifacts/viewport';

const mobilePortrait: ViewportSizing = {
  kind: 'preset',
  id: 'mobile',
  width: 390,
  height: 844,
};

const tabletPortrait: ViewportSizing = {
  kind: 'preset',
  id: 'tablet',
  width: 768,
  height: 1024,
};

const desktopPreset: ViewportSizing = {
  kind: 'preset',
  id: 'desktop',
  width: 1280,
  height: 800,
};

describe('artifact viewport rotation', () => {
  it('marks only mobile and tablet presets as rotatable', () => {
    assert.equal(isRotatableViewport(mobilePortrait), true);
    assert.equal(isRotatableViewport(tabletPortrait), true);
    assert.equal(isRotatableViewport(desktopPreset), false);
    assert.equal(isRotatableViewport({kind: 'auto'}), false);
    assert.equal(isRotatableViewport({kind: 'fill'}), false);
    assert.equal(
      isRotatableViewport({kind: 'custom', width: 500, height: 700}),
      false,
    );
  });

  it('rotates mobile and tablet presets 90 degrees between portrait and landscape', () => {
    const mobileLandscape = rotateViewport(mobilePortrait);
    assert.deepEqual(mobileLandscape, {
      kind: 'preset',
      id: 'mobile',
      width: 844,
      height: 390,
    });

    assert.equal(viewportOrientation(mobilePortrait), 'portrait');
    assert.equal(viewportOrientation(mobileLandscape), 'landscape');
    assert.deepEqual(rotateViewport(mobileLandscape), mobilePortrait);

    const tabletLandscape = rotateViewport(tabletPortrait);
    assert.deepEqual(tabletLandscape, {
      kind: 'preset',
      id: 'tablet',
      width: 1024,
      height: 768,
    });

    assert.equal(viewportOrientation(tabletPortrait), 'portrait');
    assert.equal(viewportOrientation(tabletLandscape), 'landscape');
    assert.deepEqual(rotateViewport(tabletLandscape), tabletPortrait);
  });

  it('leaves non-rotatable viewports unchanged when rotating', () => {
    assert.equal(rotateViewport(desktopPreset), desktopPreset);
    const auto: ViewportSizing = {kind: 'auto'};
    assert.equal(rotateViewport(auto), auto);
    const custom: ViewportSizing = {kind: 'custom', width: 500, height: 700};
    assert.equal(rotateViewport(custom), custom);
  });

  it('sets orientation explicitly and stays idempotent when already matching', () => {
    const landscape = setViewportOrientation(mobilePortrait, 'landscape');
    assert.deepEqual(landscape, {
      kind: 'preset',
      id: 'mobile',
      width: 844,
      height: 390,
    });

    assert.equal(setViewportOrientation(landscape, 'landscape'), landscape);
    assert.deepEqual(
      setViewportOrientation(landscape, 'portrait'),
      mobilePortrait,
    );

    assert.equal(
      setViewportOrientation(mobilePortrait, 'portrait'),
      mobilePortrait,
    );

    assert.equal(
      setViewportOrientation(desktopPreset, 'portrait'),
      desktopPreset,
    );
  });

  it('resolves rotated preset dimensions and keeps them valid for persistence', () => {
    const mobileLandscape = rotateViewport(mobilePortrait);
    assert.equal(isViewportSizing(mobileLandscape), true);
    assert.deepEqual(resolveViewport(mobileLandscape, {}, {w: 1200, h: 800}), {
      width: 844,
      height: 390,
      fills: false,
    });

    assert.equal(viewportLabel(mobileLandscape, {}), 'Mobile');

    const tabletLandscape = rotateViewport(tabletPortrait);
    assert.equal(isViewportSizing(tabletLandscape), true);
    assert.deepEqual(resolveViewport(tabletLandscape, {}, {w: 1200, h: 800}), {
      width: 1024,
      height: 768,
      fills: false,
    });

    assert.equal(viewportLabel(tabletLandscape, {}), 'Tablet');
  });

  it('rejects invalid persisted viewport dimensions', () => {
    assert.equal(
      isViewportSizing({kind: 'preset', id: 'mobile', width: 0, height: 844}),
      false,
    );

    assert.equal(
      isViewportSizing({
        kind: 'preset',
        id: 'tablet',
        width: -768,
        height: 1024,
      }),
      false,
    );

    assert.equal(
      isViewportSizing({kind: 'custom', width: Number.NaN, height: 500}),
      false,
    );
  });
});
