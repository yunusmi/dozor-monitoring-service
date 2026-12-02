/// <reference types="vite/client" />

// Public build-time variables of the panel (VITE_ prefix = shipped to the browser; never put a secret here).
interface ImportMetaEnv {
  /** "true": use the built-in fake session instead of the API (previews and screenshots while the API does not exist). */
  readonly VITE_DOZOR_FAKE_SESSION?: string;
  /** "false": no WebSocket (previews without a server). */
  readonly VITE_DOZOR_WS?: string;
}
