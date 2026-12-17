import {initLiquidGlassMotion} from './motion-tracker.mjs';
import {createSilkControls} from './silk-controls.mjs';
import {initTypographyEngine} from './typography-engine.mjs';

const motionCtrl = initLiquidGlassMotion();
const typoCtrl = initTypographyEngine();
const silkCtrl = createSilkControls();
window.addEventListener('pagehide', () => {
  motionCtrl?.destroy?.();
  typoCtrl?.destroy?.();
  silkCtrl?.destroy?.();
});
