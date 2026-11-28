      import { decodePdfImage, decodeCcitt } from './ccitt.js';
      window.ccittDecoder = { decodePdfImage, decodeCcitt };
      console.log('[CCITT] ES module loaded, decoder available');

      // Trigger re-initialization of images.js adapter if it's already loaded
      if (window.initCcittModule) {
        window.initCcittModule();
        console.log('[CCITT] Adapter initialized from ES module');
      }

      import { JpxImage, JpxError } from './openjpeg.js';
      window.jpxDecoder = { JpxImage, JpxError };
      console.log('[JPX] ES module loaded, decoder available');

      // Trigger re-initialization of images.js adapter if it's already loaded
      if (window.initJpxModule) {
        window.initJpxModule();
        console.log('[JPX] Adapter initialized from ES module');
      }
