// Marks MSE capture dormant during document_start pre-registration so
// init segments are stashed without streaming before the user clicks Start.
(() => {
  'use strict';
  if (!window.__lingoMseCapture) window.__lingoMseDormant = true;
})();
