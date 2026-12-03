/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL: string;
  readonly VITE_API_TOKEN: string;
  /** Local It site (itcan.do), default http://127.0.0.1:4700 */
  readonly VITE_IT_BASE_URL?: string;
  /** Private Cezar cockpit (SSH tunnel to VPS :4321) */
  readonly VITE_CEZAR_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
