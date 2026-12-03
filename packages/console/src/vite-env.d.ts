/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL: string;
  readonly VITE_API_TOKEN: string;
  /** Private Cezar cockpit (SSH tunnel to VPS :4321) */
  readonly VITE_CEZAR_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
