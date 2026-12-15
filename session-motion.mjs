import {initLiquidGlassMotion} from './motion-tracker.mjs';
import {initTypographyEngine} from './typography-engine.mjs';

const motionCtrl = initLiquidGlassMotion();
const typoCtrl = initTypographyEngine();
window.addEventListener('pagehide', () => {
  motionCtrl?.destroy?.();
  typoCtrl?.destroy?.();
});
