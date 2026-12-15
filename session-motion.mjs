import {initLiquidGlassMotion} from './motion-tracker.mjs';

const ctrl = initLiquidGlassMotion();
window.addEventListener('pagehide', () => ctrl?.destroy?.());
